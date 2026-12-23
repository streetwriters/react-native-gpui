#include "GpuiCertificates.h"

#if defined(_WIN32)
// clang-format off
#include <windows.h>
#include <wincrypt.h>
// clang-format on
// wincrypt.h defines names OpenSSL uses for types.
#undef X509_NAME
#undef X509_EXTENSIONS
#undef PKCS7_SIGNER_INFO
#undef OCSP_REQUEST
#undef OCSP_RESPONSE

#include <openssl/ssl.h>
#include <openssl/x509.h>

#include <memory>
#include <vector>

namespace rngpui {
namespace {

struct StoreCloser {
  void operator()(void* store) const {
    CertCloseStore(store, 0);
  }
};
struct CertificateFreer {
  void operator()(const CERT_CONTEXT* certificate) const {
    CertFreeCertificateContext(certificate);
  }
};
struct ChainFreer {
  void operator()(const CERT_CHAIN_CONTEXT* chain) const {
    CertFreeCertificateChain(chain);
  }
};
using Certificate = std::unique_ptr<const CERT_CONTEXT, CertificateFreer>;

Certificate addTo(HCERTSTORE store, const X509* certificate) {
  const int size = i2d_X509(certificate, nullptr);
  if (size <= 0) {
    return nullptr;
  }
  std::vector<unsigned char> encoded(static_cast<size_t>(size));
  auto* cursor = encoded.data();
  i2d_X509(certificate, &cursor);
  PCCERT_CONTEXT added = nullptr;
  CertAddEncodedCertificateToStore(
      store,
      X509_ASN_ENCODING,
      encoded.data(),
      static_cast<DWORD>(size),
      CERT_STORE_ADD_ALWAYS,
      &added);
  return Certificate(added);
}

// Returns an X509_V_* result.
int verify(X509_STORE_CTX* context, const std::string& hostname) {
  const std::unique_ptr<void, StoreCloser> store(
      CertOpenStore(CERT_STORE_PROV_MEMORY, 0, 0, 0, nullptr));
  if (!store) {
    return X509_V_ERR_OUT_OF_MEM;
  }
  const auto server = addTo(store.get(), X509_STORE_CTX_get0_cert(context));
  if (!server) {
    return X509_V_ERR_UNSPECIFIED;
  }
  const auto* sent = X509_STORE_CTX_get0_untrusted(context);
  for (int index = 0; index < sk_X509_num(sent); ++index) {
    addTo(store.get(), sk_X509_value(sent, index));
  }

  char serverUsage[] = szOID_PKIX_KP_SERVER_AUTH;
  LPSTR usages[] = {serverUsage};
  CERT_CHAIN_PARA parameters{};
  parameters.cbSize = sizeof(parameters);
  parameters.RequestedUsage.dwType = USAGE_MATCH_TYPE_AND;
  parameters.RequestedUsage.Usage.cUsageIdentifier = 1;
  parameters.RequestedUsage.Usage.rgpszUsageIdentifier = usages;
  PCCERT_CHAIN_CONTEXT built = nullptr;
  if (!CertGetCertificateChain(
          nullptr,
          server.get(),
          nullptr,
          store.get(),
          &parameters,
          0,
          nullptr,
          &built)) {
    return X509_V_ERR_UNSPECIFIED;
  }
  const std::unique_ptr<const CERT_CHAIN_CONTEXT, ChainFreer> chain(built);

  std::vector<wchar_t> wideHostname(hostname.size() + 1);
  MultiByteToWideChar(
      CP_UTF8,
      0,
      hostname.c_str(),
      -1,
      wideHostname.data(),
      static_cast<int>(wideHostname.size()));
  SSL_EXTRA_CERT_CHAIN_POLICY_PARA server_policy{};
  server_policy.cbSize = sizeof(server_policy);
  server_policy.dwAuthType = AUTHTYPE_SERVER;
  server_policy.pwszServerName =
      hostname.empty() ? nullptr : wideHostname.data();
  CERT_CHAIN_POLICY_PARA policy{};
  policy.cbSize = sizeof(policy);
  policy.pvExtraPolicyPara = &server_policy;
  CERT_CHAIN_POLICY_STATUS status{};
  status.cbSize = sizeof(status);
  if (!CertVerifyCertificateChainPolicy(
          CERT_CHAIN_POLICY_SSL, chain.get(), &policy, &status)) {
    return X509_V_ERR_UNSPECIFIED;
  }
  switch (static_cast<HRESULT>(status.dwError)) {
    case S_OK:
      return X509_V_OK;
    case CERT_E_EXPIRED:
      return X509_V_ERR_CERT_HAS_EXPIRED;
    case CERT_E_CN_NO_MATCH:
      return X509_V_ERR_HOSTNAME_MISMATCH;
    case CERT_E_REVOKED:
      return X509_V_ERR_CERT_REVOKED;
    default:
      return X509_V_ERR_UNABLE_TO_GET_ISSUER_CERT_LOCALLY;
  }
}

int hostnameIndex() {
  static const int index = SSL_CTX_get_ex_new_index(
      0,
      nullptr,
      nullptr,
      nullptr,
      [](void*, void* value, CRYPTO_EX_DATA*, int, long, void*) {
        delete static_cast<std::string*>(value);
      });
  return index;
}

int verifyCallback(X509_STORE_CTX* context, void* hostname) {
  const int result = verify(
      context,
      hostname == nullptr ? std::string{}
                          : *static_cast<const std::string*>(hostname));
  X509_STORE_CTX_set_error(context, result);
  return result == X509_V_OK ? 1 : 0;
}

} // namespace

void verifyWithSystem(SSL_CTX* context, const std::string& hostname) {
  std::string* owned = nullptr;
  if (!hostname.empty()) {
    owned = new std::string(hostname);
    SSL_CTX_set_ex_data(context, hostnameIndex(), owned);
  }
  SSL_CTX_set_cert_verify_callback(context, verifyCallback, owned);
}

} // namespace rngpui

#else

namespace rngpui {

void verifyWithSystem(SSL_CTX* /*context*/, const std::string& /*hostname*/) {}

} // namespace rngpui

#endif

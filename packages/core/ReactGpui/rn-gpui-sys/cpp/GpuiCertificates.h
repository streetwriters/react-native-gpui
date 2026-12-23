#pragma once

#include <openssl/types.h>
#include <string>

namespace rngpui {

// Makes the connections of `context` ask Windows whether to trust a server.
// Windows installs a root certificate the first time it verifies a chain that
// needs it, so a copy of its store misses roots it would trust. `hostname` is
// checked as well unless it is empty. Does nothing on other systems.
void verifyWithSystem(SSL_CTX* context, const std::string& hostname);

} // namespace rngpui

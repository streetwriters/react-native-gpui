/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

import useBaseUrl from '@docusaurus/useBaseUrl';
import Layout from '@theme/Layout';

import versions from '../../versions.json';
import { CURRENT_DOCS_VERSION } from '../reactNativeVersion';

const repository = 'https://github.com/streetwriters/react-native-gpui';

const VersionItem = ({ version }: { version: string }) => {
  const documentationUrl = useBaseUrl(
    `/docs/${version === CURRENT_DOCS_VERSION ? '' : version + '/'}getting-started`,
  );

  return (
    <tr>
      <th>{version}</th>
      <td>
        <a href={documentationUrl}>Documentation</a>
      </td>
      <td>
        <a href={`${repository}/releases`}>Changelog</a>
      </td>
    </tr>
  );
};

const VersionTable = ({ items }: { items: string[] }) => (
  <div className="table-wrapper">
    <table className="versions">
      <tbody>
        {items.map(version => (
          <VersionItem key={'version_' + version} version={version} />
        ))}
      </tbody>
    </table>
  </div>
);

const Versions = () => {
  return (
    <Layout title="Versions">
      <div className="versions-page">
        <h1>Docs Versions</h1>
        <p>
          The documentation is versioned by the React Native version the desktop
          platform targets.
        </p>
        <h2>Latest version</h2>
        <VersionTable items={[CURRENT_DOCS_VERSION]} />
        <h2>Previous versions</h2>
        <VersionTable items={versions} />
      </div>
    </Layout>
  );
};

export default Versions;

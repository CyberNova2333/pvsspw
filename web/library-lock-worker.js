// SPDX-License-Identifier: AGPL-3.0-only
// The file is only an identity. Ownership lasts exactly as long as the OPFS handle.
let release;
self.onmessage = async ({data}) => {
  try {
    if (data === 'release') {
      await release();
      release = undefined;
      self.postMessage({state:'released'});
      return;
    }
    const file = globalThis.FileSystemFileHandle?.prototype;
    const canUseWriter = data === 'acquire-with-web-lock' && file?.createWritable;
    if (!navigator.storage?.getDirectory || !(file?.createSyncAccessHandle || canUseWriter)) {
      self.postMessage({state:'unsupported', reason:'此环境未提供可用的浏览器文件锁。'});
      return;
    }
    const root = await navigator.storage.getDirectory();
    const marker = await root.getFileHandle('.pvsspw-library.lock', {create:true});
    if (file.createSyncAccessHandle) {
      const handle = await marker.createSyncAccessHandle();
      release = () => handle.close();
    } else {
      // Web Locks serialize writer-only tabs. An open writer also conflicts
      // with a sync handle on the same file in a tab that lacks Web Locks.
      const writer = await marker.createWritable();
      release = () => writer.abort();
    }
    self.postMessage({state:'held'});
  } catch (error) {
    const state = data !== 'release' && error.name === 'NoModificationAllowedError' ? 'busy' : 'error';
    self.postMessage({state, reason:error.message});
  }
};

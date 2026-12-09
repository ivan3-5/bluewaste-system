const downloads = Array.from(document.querySelectorAll('[data-apk-download]'));

async function downloadApk() {
  const status = this.parentElement.querySelector('[role="status"]');
  downloads.forEach(button => { button.disabled = true; });
  try {
    if (!('DecompressionStream' in window)) {
      status.textContent = 'Open this page in a current browser to download the Android APK.';
      return;
    }
    status.textContent = 'Preparing the Android download…';
    const manifestResponse = await fetch('downloads/apk-download.json');
    if (!manifestResponse.ok) throw new Error('Download information unavailable');
    const { file, size, transferSize } = await manifestResponse.json();
    const response = await fetch(`downloads/${file}`);
    if (!response.ok || !response.body) throw new Error('Download interrupted');

    let received = 0;
    let lastPercent = -1;
    const progress = new TransformStream({
      transform(chunk, controller) {
        received += chunk.byteLength;
        const percent = Math.min(100, Math.floor(received * 100 / transferSize));
        if (percent !== lastPercent) {
          status.textContent = `Downloading Android APK · ${percent}%`;
          lastPercent = percent;
        }
        controller.enqueue(chunk);
      },
    });
    const stream = response.body.pipeThrough(progress).pipeThrough(new DecompressionStream('gzip'));
    const apk = await new Response(stream, { headers: { 'Content-Type': 'application/vnd.android.package-archive' } }).blob();
    if (received !== transferSize || apk.size !== size) throw new Error('Incomplete Android download');
    const url = URL.createObjectURL(apk);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'BlueWaste.apk';
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    status.textContent = 'BlueWaste.apk is ready. Open it from Downloads to install.';
  } catch {
    status.textContent = 'The APK download was interrupted. Check your connection and try again.';
  } finally {
    downloads.forEach(button => { button.disabled = false; });
  }
}

downloads.forEach(button => button.addEventListener('click', downloadApk));

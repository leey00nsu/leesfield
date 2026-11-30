export function trackUploadRecovery(baseURL) {
  const uploadURL = new URL("/api/media-assets/uploads", baseURL).href;
  const incomplete = new Map();
  const limited = new Map();
  const aborts = [];
  const consoleErrors = [];

  return {
    response(response) {
      const request = response.request();
      if (request.method() !== "POST" || request.url() !== uploadURL) return false;
      const body = request.postData();
      if (!body) return false;
      const status = response.status();
      if (status === 201) {
        for (const attempt of incomplete.get(body) ?? []) attempt.recovered = true;
        incomplete.delete(body);
        return false;
      }
      const delay = response.headers()["retry-after"]?.trim();
      if (status !== 429 || !delay
        || !(/^\d+$/.test(delay) || (/^[A-Za-z]{3}, /.test(delay) && Number.isFinite(Date.parse(delay))))) return false;
      const attempt = { recovered: false };
      const attempts = incomplete.get(body) ?? [];
      attempts.push(attempt);
      incomplete.set(body, attempts);
      limited.set(request, attempt);
      return true;
    },
    aborted(request, error) {
      if (request.method() !== "POST" || request.url() !== uploadURL || error !== "net::ERR_ABORTED") return false;
      aborts.push(request);
      return true;
    },
    console(message) {
      if (message.location().url !== uploadURL
        || !/^Failed to load resource: the server responded with a status of 429(?: \(Too Many Requests\))?$/.test(message.text())) return false;
      consoleErrors.push(`console.error: ${message.text()} (${uploadURL})`);
      return true;
    },
    recovered() {
      return [...limited.keys()].filter(request => limited.get(request).recovered);
    },
    errors() {
      return [
        ...[...limited.values()].filter(attempt => !attempt.recovered).map(() => `http 429: POST ${uploadURL}`),
        ...aborts.filter(request => !limited.get(request)?.recovered).map(() => `requestfailed: POST ${uploadURL} (net::ERR_ABORTED)`),
        // Chromium console messages don't carry a request ID. Suppress only
        // the resource diagnostics accounted for by tracked, recovered 429s.
        ...(incomplete.size || consoleErrors.length > limited.size ? consoleErrors : []),
      ];
    },
  };
}

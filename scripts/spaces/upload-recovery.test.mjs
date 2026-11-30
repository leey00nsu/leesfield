// @vitest-environment node
import { expect, test } from "vitest";
import { trackUploadRecovery } from "./e2e/upload-recovery.mjs";

const origin = "http://localhost:3100";
const endpoint = origin + "/api/media-assets/uploads";
const request = (fileName, url = endpoint) => ({
  url: () => url,
  method: () => "POST",
  postData: () => JSON.stringify({ fileName, fileSize: 128 }),
});
const response = (source, status, retryAfter) => ({
  request: () => source,
  status: () => status,
  headers: () => retryAfter ? { "retry-after": retryAfter } : {},
});
const consoleError = {
  location: () => ({ url: endpoint }),
  text: () => "Failed to load resource: the server responded with a status of 429 (Too Many Requests)",
};

test("ignores retry diagnostics only after the same upload is accepted", () => {
  const uploads = trackUploadRecovery(origin);
  const wav = request("second.wav");
  expect(uploads.response(response(wav, 429, "1"))).toBe(true);
  uploads.console(consoleError);
  uploads.aborted(wav, "net::ERR_ABORTED");
  uploads.response(response(request("third.mp4"), 201));
  expect(uploads.errors()).toHaveLength(3);
  uploads.response(response(request("second.wav"), 201));
  expect(uploads.recovered()).toEqual([wav]);
  expect(uploads.errors()).toEqual([]);
});

test("preserves unrelated failures and rate limits without a valid retry header", () => {
  const uploads = trackUploadRecovery(origin);
  const wav = request("second.wav");
  expect(uploads.response(response(wav, 429, "later"))).toBe(false);
  expect(uploads.response(response(wav, 500))).toBe(false);
  expect(uploads.response(response(request("other.png", endpoint + "/confirm"), 429, "1"))).toBe(false);
  uploads.aborted(wav, "net::ERR_ABORTED");
  uploads.console(consoleError);
  uploads.response(response(request("second.wav"), 201));
  expect(uploads.errors()).toHaveLength(2);
});

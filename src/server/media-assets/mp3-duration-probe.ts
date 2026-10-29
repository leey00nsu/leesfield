import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileTypeFromBuffer } from "file-type";

const run = promisify(execFile);

/** Native fallback for valid MP3 headers the primary demuxer cannot recognize. */
export async function probeMp3Duration(buffer: Buffer): Promise<number | undefined> {
  let directory: string | undefined;
  try {
    if ((await fileTypeFromBuffer(buffer))?.mime !== "audio/mpeg") return undefined;
    directory = await mkdtemp(join(tmpdir(), "leesfield-audio-probe-"));
    const path = join(directory, "input.mp3");
    await writeFile(path, buffer);
    const { stdout } = await run("ffprobe", ["-v", "error", "-protocol_whitelist", "file", "-f", "mp3", "-i", path,
      "-select_streams", "a:0", "-show_entries", "format=duration:stream=codec_name,sample_rate,channels", "-of", "json"], {
      timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 32 * 1024, windowsHide: true, encoding: "utf8",
    });
    const data = JSON.parse(stdout), stream = data.streams?.[0], duration = Number(data.format?.duration);
    return stream?.codec_name === "mp3" && Number(stream.sample_rate) > 0 && Number(stream.channels) > 0
      && Number.isFinite(duration) && duration > 0 ? duration : undefined;
  } catch {
    // Missing native runtime, corrupt media and timeouts remain unmeasurable.
    return undefined;
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true });
  }
}

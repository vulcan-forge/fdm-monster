import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { z } from "zod";
import { BadRequestException, NotFoundException } from "@/exceptions/runtime.exceptions";

const source = z.enum(["chime", "youtube", "mp3"]);
const idPattern = /^[a-zA-Z0-9_-]{11}$/;
const configSchema = z.object({
  enabled: z.boolean(),
  source,
  youtubeId: z.string().regex(idPattern).nullable(),
  mp3Name: z.string().nullable(),
  mp3Version: z.string().uuid().nullable(),
});
export type FinishAlarmConfig = z.infer<typeof configSchema>;
const defaultConfig: FinishAlarmConfig = {
  enabled: false,
  source: "chime",
  youtubeId: null,
  mp3Name: null,
  mp3Version: null,
};
export const alarmUpdateSchema = z
  .object({
    enabled: z.boolean(),
    source,
    youtubeUrl: z.string().trim().min(1).max(2048).optional(),
  })
  .strict();

export function youtubeVideoId(value: string): string {
  if (idPattern.test(value)) return value;
  let url: URL;
  try {
    url = new URL(value.includes("://") ? value : "https://" + value);
  } catch {
    throw new BadRequestException("Enter a valid YouTube video link.");
  }
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  let id: string | null = null;
  if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.port) {
    if (host === "youtu.be") id = url.pathname.match(/^\/([^/]+)\/?$/)?.[1] ?? null;
    else if (["youtube.com", "m.youtube.com", "music.youtube.com", "youtube-nocookie.com"].includes(host)) {
      id =
        url.pathname.replace(/\/$/, "") === "/watch"
          ? url.searchParams.get("v")
          : (url.pathname.match(/^\/(?:embed|shorts|live|v)\/([^/]+)\/?$/)?.[1] ?? null);
    }
  }
  if (!id || !idPattern.test(id)) throw new BadRequestException("Use a YouTube link to an individual video.");
  return id;
}

// Skip an optional ID3v2 tag and require an MPEG Layer III audio header.
// ID3 metadata alone, or a filename extension alone, does not identify MP3 audio.
function hasMp3Header(audio: Buffer) {
  let start = 0;
  if (audio.toString("ascii", 0, 3) === "ID3") {
    if (audio.length < 10 || audio[3] < 2 || audio[3] > 4) return false;
    for (const byte of audio.subarray(6, 10)) {
      if (byte > 127) return false;
      start = start * 128 + byte;
    }
    start += 10 + (audio[3] === 4 && audio[5] & 0x10 ? 10 : 0);
  }
  // Encoders may leave zero padding before the first frame.
  while (start < audio.length && audio[start] === 0) start++;
  if (start + 4 >= audio.length) return false;
  const flags = audio[start + 1],
    encoding = audio[start + 2];
  return (
    audio[start] === 0xff &&
    (flags & 0xe0) === 0xe0 &&
    (flags & 0x18) !== 0x08 &&
    (flags & 0x06) === 0x02 &&
    (encoding & 0xf0) !== 0xf0 &&
    (encoding & 0x0c) !== 0x0c
  );
}

export class FinishAlarmStore {
  private writes: Promise<unknown> = Promise.resolve();

  constructor(private readonly dir: string) {}

  async read(): Promise<FinishAlarmConfig> {
    try {
      return configSchema.parse(JSON.parse(await readFile(join(this.dir, "config.json"), "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...defaultConfig };
      throw error;
    }
  }

  private serialize<T>(action: () => Promise<T>): Promise<T> {
    const result = this.writes.then(action);
    this.writes = result.catch(() => undefined);
    return result;
  }

  private async commit(config: FinishAlarmConfig) {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const temporary = join(this.dir, randomUUID() + ".tmp");
    try {
      await writeFile(temporary, JSON.stringify(config), { flag: "wx", mode: 0o600 });
      await rename(temporary, join(this.dir, "config.json"));
    } finally {
      await rm(temporary, { force: true });
    }
    return config;
  }

  update(input: z.infer<typeof alarmUpdateSchema>) {
    return this.serialize(async () => {
      const config = await this.read();
      if (input.youtubeUrl !== undefined) config.youtubeId = youtubeVideoId(input.youtubeUrl);
      if (input.source === "youtube" && !config.youtubeId)
        throw new BadRequestException("Enter a YouTube video link first.");
      if (input.source === "mp3" && !config.mp3Version) throw new BadRequestException("Upload an MP3 first.");
      return this.commit({ ...config, enabled: input.enabled, source: input.source });
    });
  }

  upload(name: string, audio: Buffer) {
    if (!hasMp3Header(audio)) throw new BadRequestException("Choose an MP3 file containing MPEG Layer III audio.");
    const mp3Name = basename(name.replaceAll("\\", "/"))
      .replace(/[\u0000-\u001f\u007f]/g, "")
      .slice(0, 200);
    return this.serialize(async () => {
      const previous = await this.read();
      const mp3Version = randomUUID();
      const file = join(this.dir, mp3Version + ".mp3");
      const next = { ...previous, mp3Version, mp3Name: mp3Name || "Alarm.mp3", source: "mp3" as const };
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      try {
        await writeFile(file, audio, { flag: "wx", mode: 0o600 });
        await this.commit(next);
      } catch (error) {
        await rm(file, { force: true });
        throw error;
      }
      if (previous.mp3Version)
        await rm(join(this.dir, previous.mp3Version + ".mp3"), { force: true }).catch(() => undefined);
      return next;
    });
  }

  openMp3() {
    // Acquire the descriptor before a concurrent replacement unlinks the old file.
    return this.serialize(async () => {
      const { mp3Version } = await this.read();
      if (!mp3Version) throw new NotFoundException("No alarm MP3 has been uploaded.");
      return open(join(this.dir, mp3Version + ".mp3"), "r");
    });
  }
}

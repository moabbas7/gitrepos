/**
 * MP4 sanity check before anything is uploaded: walks the ISO-BMFF boxes and requires an `ftyp`,
 * a `moov` and an `mdat`, a video track of the agreed size (1080 × 1920) in H.264 (`avc1`/`avc3`),
 * and an AAC (`mp4a`) audio track. Pure; reads only box headers.
 */
export interface Mp4Info {
  width: number;
  height: number;
  durationSec: number | null;
  videoCodec: string;
  audioCodec: string | null;
}

interface Box {
  type: string;
  start: number; // payload start
  end: number;
}

function boxes(buf: Buffer, from: number, to: number): Box[] {
  const out: Box[] = [];
  let p = from;
  while (p + 8 <= to) {
    let size = buf.readUInt32BE(p);
    const type = buf.toString("latin1", p + 4, p + 8);
    let header = 8;
    if (size === 1) {
      if (p + 16 > to) break;
      size = Number(buf.readBigUInt64BE(p + 8));
      header = 16;
    } else if (size === 0) size = to - p;
    if (size < header || p + size > to) throw new Error(`MP4 box "${type}" at ${p} runs past the end of the file`);
    out.push({ type, start: p + header, end: p + size });
    p += size;
  }
  return out;
}

const child = (buf: Buffer, b: Box, type: string) => boxes(buf, b.start, b.end).find((x) => x.type === type);

export function inspectMp4(buf: Buffer): Mp4Info {
  if (buf.length < 16) throw new Error("video is empty or truncated");
  const top = boxes(buf, 0, buf.length);
  if (top[0]?.type !== "ftyp") throw new Error("video is not an MP4 (no ftyp box first)");
  const moov = top.find((b) => b.type === "moov");
  if (!moov) throw new Error("MP4 has no moov box");
  if (!top.some((b) => b.type === "mdat")) throw new Error("MP4 has no mdat box (no media data)");

  let video: { width: number; height: number; codec: string; duration: number | null } | null = null;
  let audio: string | null = null;
  for (const trak of boxes(buf, moov.start, moov.end).filter((b) => b.type === "trak")) {
    const tkhd = child(buf, trak, "tkhd");
    const mdia = child(buf, trak, "mdia");
    if (!tkhd || !mdia) continue;
    const hdlr = child(buf, mdia, "hdlr");
    const handler = hdlr ? buf.toString("latin1", hdlr.start + 8, hdlr.start + 12) : "";
    const stsd = (() => {
      const minf = child(buf, mdia, "minf");
      const stbl = minf && child(buf, minf, "stbl");
      return stbl && child(buf, stbl, "stsd");
    })();
    const codec = stsd && stsd.start + 16 <= stsd.end ? buf.toString("latin1", stsd.start + 12, stsd.start + 16) : "";
    if (handler === "vide" && !video) {
      const v1 = buf[tkhd.start] === 1;
      const off = tkhd.start + (v1 ? 88 : 76);
      const width = buf.readUInt32BE(off) / 65536;
      const height = buf.readUInt32BE(off + 4) / 65536;
      const mdhd = child(buf, mdia, "mdhd");
      let duration: number | null = null;
      if (mdhd) {
        const m1 = buf[mdhd.start] === 1;
        const scale = buf.readUInt32BE(mdhd.start + (m1 ? 20 : 12));
        const d = m1 ? Number(buf.readBigUInt64BE(mdhd.start + 24)) : buf.readUInt32BE(mdhd.start + 16);
        duration = scale ? Math.round((d / scale) * 10) / 10 : null;
      }
      video = { width, height, codec, duration };
    } else if (handler === "soun" && !audio) audio = codec;
  }
  if (!video) throw new Error("MP4 has no video track");
  if (video.codec !== "avc1" && video.codec !== "avc3") throw new Error(`MP4 video is ${video.codec || "an unknown codec"}, not H.264`);
  if (video.width !== 1080 || video.height !== 1920) throw new Error(`MP4 video is ${video.width}×${video.height}, not 1080×1920`);
  if (audio !== "mp4a") throw new Error(audio ? `MP4 audio is ${audio}, not AAC` : "MP4 has no audio track");
  return { width: video.width, height: video.height, durationSec: video.duration, videoCodec: video.codec, audioCodec: audio };
}

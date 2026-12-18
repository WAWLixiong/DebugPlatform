import { describe, expect, it } from "vitest";
import { FrameDecoder, FRAME_CREDIT, FRAME_DATA, MAX_FRAME_PAYLOAD, encodeFrame, splitHandshake } from "./framed.ts";

describe("framed protocol", () => {
  it("round-trips frames across arbitrary chunk boundaries", () => {
    const payloadA = Buffer.from("hello world", "utf8");
    const payloadB = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }), "utf8");
    const stream = Buffer.concat([
      encodeFrame(0, FRAME_DATA, payloadA),
      encodeFrame(7, FRAME_CREDIT, payloadB),
    ]);
    const decoder = new FrameDecoder();
    const frames = [];
    for (let i = 0; i < stream.length; i += 3) {
      frames.push(...decoder.push(stream.subarray(i, i + 3)));
    }
    expect(frames).toHaveLength(2);
    expect(frames[0]!.channel).toBe(0);
    expect(frames[0]!.kind).toBe(FRAME_DATA);
    expect(frames[0]!.payload.toString("utf8")).toBe("hello world");
    expect(frames[1]!.channel).toBe(7);
    expect(frames[1]!.kind).toBe(FRAME_CREDIT);
    expect(JSON.parse(frames[1]!.payload.toString("utf8")).id).toBe(1);
    expect(decoder.pendingBytes).toBe(0);
  });

  it("handles empty payload frames", () => {
    const decoder = new FrameDecoder();
    const frames = decoder.push(encodeFrame(3, 2, Buffer.alloc(0)));
    expect(frames).toHaveLength(1);
    expect(frames[0]!.payload.length).toBe(0);
  });

  it("rejects oversized frame lengths", () => {
    const header = Buffer.alloc(9);
    header.writeUInt32LE(0, 0);
    header[4] = FRAME_DATA;
    header.writeUInt32LE(MAX_FRAME_PAYLOAD + 1, 5);
    expect(() => new FrameDecoder().push(header)).toThrow(/too large/);
  });

  it("splits the JSON hello handshake line from subsequent framed bytes", () => {
    const line = Buffer.from('{"jsonrpc":"2.0","id":0,"result":{"version":"0.1.23"}}\n');
    const rest = encodeFrame(0, FRAME_DATA, Buffer.from("x"));
    expect(splitHandshake(Buffer.from('{"partial":'))).toBeNull();
    const split = splitHandshake(Buffer.concat([line, rest]));
    expect(split).not.toBeNull();
    expect(JSON.parse(split!.line).result.version).toBe("0.1.23");
    expect(split!.rest.equals(rest)).toBe(true);
  });
});

// Unit tests that need no emulator: MemFS, pkt-line and smart-HTTP parsers, diff, text merge.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { concatBytes, utf8 } from "../src/bytes.ts";
import { mergeText } from "../src/merge.ts";
import { MemFS } from "../src/memfs.ts";
import { FLUSH, pkt, PktReader, pktText } from "../src/pktline.ts";
import { parseAdvertisement, parseReceivePackResponse, parseUploadPackResponse } from "../src/transport.ts";
import { countLines, diffLines, mapLines, splitLinesLatin1, trimCommonTail } from "../src/xdiff.ts";

const code = (e: unknown) => (e as { code?: string }).code;

describe("MemFS", () => {
  it("implements the promise fs subset with Node-style error codes", async () => {
    const fs = new MemFS().promises;
    assert.ok(Object.getOwnPropertyDescriptor(new MemFS(), "promises")?.enumerable, "promises must be enumerable for isomorphic-git");
    await assert.rejects((fs.readFile as () => Promise<unknown>)(), (e) => code(e) === "EINVAL", "readFile() with no args rejects (isomorphic-git's promise probe)");
    await assert.rejects(fs.readFile("/nope"), (e) => code(e) === "ENOENT");
    await assert.rejects(fs.writeFile("/a/b/c", "x"), (e) => code(e) === "ENOENT");
    await fs.mkdir("/a");
    await assert.rejects(fs.mkdir("/a"), (e) => code(e) === "EEXIST");
    await fs.mkdir("/a/b/c/d", { recursive: true });
    await fs.writeFile("/a/b/file.txt", "hello");
    assert.equal(await fs.readFile("/a/b/file.txt", "utf8"), "hello");
    assert.deepEqual([...((await fs.readFile("/a/b/file.txt")) as Uint8Array)], [...utf8("hello")]);
    assert.deepEqual((await fs.readdir("/a/b")).sort(), ["c", "file.txt"]);
    await assert.rejects(fs.readdir("/a/b/file.txt"), (e) => code(e) === "ENOTDIR");
    assert.ok((await fs.stat("/a/b")).isDirectory());
    assert.ok((await fs.stat("/a/b/file.txt")).isFile());
    await assert.rejects(fs.rmdir("/a/b"), (e) => code(e) === "ENOTEMPTY");
    await fs.symlink("b/file.txt", "/a/link");
    assert.ok((await fs.lstat("/a/link")).isSymbolicLink());
    assert.equal(await fs.readlink("/a/link"), "b/file.txt");
    assert.equal(await fs.readFile("/a/link", "utf8"), "hello");
    await fs.unlink("/a/b/file.txt");
    await assert.rejects(fs.stat("/a/b/file.txt"), (e) => code(e) === "ENOENT");
    const data = new Uint8Array([1, 2, 3]);
    await fs.writeFile("/a/bin", data);
    data[0] = 9; // the fs keeps its own copy
    assert.deepEqual([...((await fs.readFile("/a/bin")) as Uint8Array)], [1, 2, 3]);
  });
});

describe("pkt-line and smart-HTTP parsing", () => {
  it("pkt-line round trip, flush/delim, truncation errors", () => {
    const buf = concatBytes([pkt("hello\n"), FLUSH, utf8("0001"), pkt(new Uint8Array([1, 2, 3]))]);
    const r = new PktReader(buf);
    const a = r.next();
    assert.ok(a && a.kind === "data" && pktText(a.data) === "hello");
    assert.deepEqual(r.next(), { kind: "flush" });
    assert.deepEqual(r.next(), { kind: "delim" });
    const b = r.next();
    assert.ok(b && b.kind === "data" && b.data.length === 3);
    assert.equal(r.next(), null);
    assert.throws(() => new PktReader(utf8("00ffabc")).next(), /truncated/);
    assert.throws(() => new PktReader(utf8("zzzz")).next(), /bad pkt-line/);
  });

  it("parses ref advertisements (refs, peeled tags, symrefs, empty repos)", () => {
    const oid = (c: string) => c.repeat(40);
    const body = concatBytes([
      pkt("# service=git-upload-pack\n"),
      FLUSH,
      pkt(`${oid("a")} HEAD\0multi_ack side-band-64k ofs-delta symref=HEAD:refs/heads/live agent=git/2.43.0\n`),
      pkt(`${oid("a")} refs/heads/live\n`),
      pkt(`${oid("b")} refs/tags/v1\n`),
      pkt(`${oid("c")} refs/tags/v1^{}\n`),
      FLUSH,
    ]);
    const adv = parseAdvertisement(body, "git-upload-pack");
    assert.deepEqual(Object.fromEntries(adv.refs), { HEAD: oid("a"), "refs/heads/live": oid("a"), "refs/tags/v1": oid("b") });
    assert.equal(adv.peeled.get("refs/tags/v1"), oid("c"));
    assert.equal(adv.symrefs.get("HEAD"), "refs/heads/live");
    assert.ok(adv.caps.has("side-band-64k"));
    const empty = concatBytes([pkt("# service=git-receive-pack\n"), FLUSH, pkt(`${"0".repeat(40)} capabilities^{}\0report-status atomic\n`), FLUSH]);
    const e = parseAdvertisement(empty, "git-receive-pack");
    assert.equal(e.refs.size, 0);
    assert.ok(e.caps.has("atomic"));
    assert.throws(() => parseAdvertisement(pkt("nope\n"), "git-upload-pack"), /service=/);
  });

  it("parses report-status with and without side-band", () => {
    const status = concatBytes([pkt("unpack ok\n"), pkt("ok refs/heads/live\n"), pkt("ng refs/notes/evidence failed to update ref\n"), FLUSH]);
    const plain = parseReceivePackResponse(status, false);
    assert.equal(plain.unpackOk, true);
    assert.deepEqual(plain.refs.get("refs/heads/live"), { ok: true });
    assert.deepEqual(plain.refs.get("refs/notes/evidence"), { ok: false, reason: "failed to update ref" });
    const band = (n: number, d: Uint8Array) => pkt(concatBytes([new Uint8Array([n]), d]));
    const sb = parseReceivePackResponse(concatBytes([band(2, utf8("error: cannot lock ref\n")), band(1, status), FLUSH]), true);
    assert.equal(sb.messages, "error: cannot lock ref\n");
    assert.equal(sb.refs.size, 2);
    assert.throws(() => parseReceivePackResponse(concatBytes([band(3, utf8("fatal")), FLUSH]), true), /fatal/);
    const unpackFail = parseReceivePackResponse(concatBytes([pkt("unpack index-pack abnormal exit\n"), pkt("ng refs/heads/live unpacker error\n"), FLUSH]), false);
    assert.equal(unpackFail.unpackOk, false);
  });

  it("parses upload-pack responses (shallow section, NAK/ACK, side-band pack, ERR)", () => {
    const pack = utf8("PACK....");
    const band = (n: number, d: Uint8Array) => pkt(concatBytes([new Uint8Array([n]), d]));
    const r = parseUploadPackResponse(concatBytes([pkt(`shallow ${"a".repeat(40)}\n`), FLUSH, pkt("NAK\n"), band(2, utf8("progress")), band(1, pack), FLUSH]), { shallowSection: true, sideband: true });
    assert.deepEqual(r.shallow, ["a".repeat(40)]);
    assert.deepEqual([...(r.pack ?? [])], [...pack]);
    const raw = parseUploadPackResponse(concatBytes([pkt(`ACK ${"b".repeat(40)}\n`), pack]), { shallowSection: false, sideband: false });
    assert.deepEqual([...(raw.pack ?? [])], [...pack]);
    assert.throws(() => parseUploadPackResponse(pkt("ERR upload-pack: not our ref\n"), { shallowSection: false, sideband: true }), /not our ref/);
  });

  it("parses a deepen response with no shallow section at all (real Artifacts, 2026-10-03)", () => {
    const pack = utf8("PACK....");
    const band = (n: number, d: Uint8Array) => pkt(concatBytes([new Uint8Array([n]), d]));
    const r = parseUploadPackResponse(concatBytes([pkt("NAK\n"), band(1, pack), FLUSH]), { shallowSection: true, sideband: true });
    assert.deepEqual(r.shallow, []);
    assert.deepEqual([...(r.pack ?? [])], [...pack]);
  });
});

describe("git-compatible line diff", () => {
  const L = (s: string) => splitLinesLatin1(utf8(s));
  it("splits lines keeping LFs; a missing final newline is its own line", () => {
    assert.deepEqual(L("a\nb\nc"), ["a\n", "b\n", "c"]);
    assert.deepEqual(L(""), []);
    assert.equal(countLines(utf8("a\nb\nc")), 3);
    assert.equal(countLines(utf8("a\nb\n")), 2);
  });
  it("marks changes and maps unchanged lines", () => {
    const d = diffLines(L("a\nb\nc\n"), L("a\nx\nc\n"));
    assert.deepEqual([...d.changedA], [0, 1, 0]);
    assert.deepEqual([...d.changedB], [0, 1, 0]);
    assert.deepEqual([...mapLines(utf8("a\nb\nc\n"), utf8("a\nb\nc\nd\n"))], [0, 1, 2, -1]);
    assert.deepEqual([...mapLines(utf8(""), utf8("a\nb\n"))], [-1, -1]);
    assert.deepEqual([...mapLines(utf8("a\nb\n"), utf8(""))], []);
    assert.deepEqual([...mapLines(utf8("a\nb"), utf8("a\nb\n"))], [0, -1], "adding the final newline changes the last line");
  });
  it("slides insertions like git (indent heuristic) and trims >1KiB common tails", () => {
    // inserting a function between two others: git attributes the new block, not the shared "}"/blank lines
    const before = "function a() {\n  return 1;\n}\n\nfunction c() {\n  return 3;\n}\n";
    const after = "function a() {\n  return 1;\n}\n\nfunction b() {\n  return 2;\n}\n\nfunction c() {\n  return 3;\n}\n";
    assert.deepEqual([...mapLines(utf8(before), utf8(after))], [0, 1, 2, 3, -1, -1, -1, -1, 4, 5, 6]);
    const tail = "x\n".repeat(1500);
    const t = trimCommonTail(utf8("head1\n" + tail), utf8("head2\nmore\n" + tail));
    assert.ok(t.a.length < 1100 && t.b.length < 1110);
    const m = mapLines(utf8("head1\n" + tail), utf8("head2\nmore\n" + tail));
    assert.equal(m.length, 1502);
    assert.equal(m[0], -1);
    assert.equal(m[1], -1);
    assert.equal(m[1501], 1500);
  });
});

describe("text merge (diff3)", () => {
  const lines = (s: string) => splitLinesLatin1(utf8(s));
  it("merges disjoint edits, keeps identical edits, conflicts on overlapping or adjacent edits", () => {
    const base = lines("1\n2\n3\n4\n5\n");
    assert.deepEqual(mergeText(base, lines("1\nA\n3\n4\n5\n"), lines("1\n2\n3\n4\nB\n")), lines("1\nA\n3\n4\nB\n"));
    assert.deepEqual(mergeText(base, lines("1\nA\n3\n4\n5\n"), lines("1\nA\n3\n4\n5\n")), lines("1\nA\n3\n4\n5\n"));
    assert.equal(mergeText(base, lines("1\nA\n3\n4\n5\n"), lines("1\nB\n3\n4\n5\n")), null);
    assert.equal(mergeText(base, lines("1\nA\n3\n4\n5\n"), lines("1\n2\nB\n4\n5\n")), null, "adjacent changes conflict, as in git");
    assert.deepEqual(mergeText(base, lines("0\n1\n2\n3\n4\n5\n"), lines("1\n2\n3\n4\n5\n6\n")), lines("0\n1\n2\n3\n4\n5\n6\n"));
  });
});

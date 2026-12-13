/**
 * Regression guards for audio transcription/translation combo quality validation
 * when an STT provider legitimately returns an empty transcript (silent or
 * non-speech audio chunk), e.g. Deepgram Nova-3 returning `200 {"text":""}` or
 * plain-text/SRT/VTT empty bodies through an `stt` combo.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { handleComboChat, validateResponseQuality } from "../../open-sse/services/combo.ts";
import {
  hasTrustedEmptyTurn,
  inheritEmptyTurnPolicy,
  markTrustedEmptyAudioResponse,
} from "../../open-sse/utils/emptyTurnPolicy.ts";

const silentLog = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

describe("audio combo empty transcript quality validation", () => {
  it("accepts marked JSON {" + '"text":""' + "} from an STT combo target without 502 failover", async () => {
    let calls = 0;
    const response = await handleComboChat({
      endpointCapability: "audio-transcriptions",
      body: { model: "stt" },
      combo: {
        name: "stt",
        strategy: "priority",
        models: ["deepgram/nova-3"],
      },
      handleSingleModel: async () => {
        calls += 1;
        return markTrustedEmptyAudioResponse(
          new Response(JSON.stringify({ text: "" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        );
      },
      log: silentLog,
    } as any);

    assert.equal(calls, 1);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { text: "" });
  });

  it("accepts marked verbose_json with empty text and zero words", async () => {
    const res = markTrustedEmptyAudioResponse(
      new Response(
        JSON.stringify({
          task: "transcribe",
          language: "en",
          duration: 0.84,
          text: "",
          words: [],
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        }
      )
    );

    const verdict = await validateResponseQuality(res, false, silentLog, null, null, () =>
      hasTrustedEmptyTurn(res)
    );
    assert.equal(verdict.valid, true, `expected valid, got reason: ${verdict.reason}`);
  });

  it("accepts marked text/plain empty and non-empty STT responses (response_format=text/srt/vtt)", async () => {
    for (const body of ["", "   \n", "Hello world\n", "1\n00:00:00,000 --> 00:00:01,000\nHi\n"]) {
      const res = markTrustedEmptyAudioResponse(
        new Response(body, {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" },
        })
      );
      const verdict = await validateResponseQuality(res, false, silentLog, null, null, () =>
        hasTrustedEmptyTurn(res)
      );
      assert.equal(
        verdict.valid,
        true,
        `expected valid for text/plain body ${JSON.stringify(body)}, got reason: ${verdict.reason}`
      );
    }
  });

  it("still rejects masked 200 JSON error envelopes even when marked as trusted audio response", async () => {
    const res = markTrustedEmptyAudioResponse(
      new Response(JSON.stringify({ error: { message: "upstream STT quota exhausted" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );

    const verdict = await validateResponseQuality(res, false, silentLog, null, null, () =>
      hasTrustedEmptyTurn(res)
    );
    assert.equal(verdict.valid, false);
    assert.match(verdict.reason ?? "", /upstream error in 200 body/);
  });

  it("still rejects unmarked JSON {" + '"text":""' + "} responses", async () => {
    const res = new Response(JSON.stringify({ text: "" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

    const verdict = await validateResponseQuality(res, false, silentLog, null, null, () =>
      hasTrustedEmptyTurn(res)
    );
    assert.equal(verdict.valid, false);
    assert.equal(verdict.reason, "empty content in JSON response");
  });

  it("does not mark non-2xx responses and propagates marker via inheritEmptyTurnPolicy", () => {
    const failed = markTrustedEmptyAudioResponse(new Response("{}", { status: 500 }));
    assert.equal(hasTrustedEmptyTurn(failed), false);

    const source = markTrustedEmptyAudioResponse(new Response('{"text":""}', { status: 200 }));
    const wrapped = new Response(source.body, { status: 200, headers: source.headers });
    assert.equal(hasTrustedEmptyTurn(wrapped), false);
    inheritEmptyTurnPolicy(source, wrapped);
    assert.equal(hasTrustedEmptyTurn(wrapped), true);
  });
});

describe("route-level /v1/audio/transcriptions combo empty transcript", () => {
  it("returns HTTP 200 {" + '"text":""' + "} when combo target returns empty transcript JSON", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-audio-empty-route-"));
    const prevDataDir = process.env.DATA_DIR;
    const prevSecret = process.env.API_KEY_SECRET;
    process.env.DATA_DIR = tmpDir;
    process.env.API_KEY_SECRET = "audio-empty-route-test";
    const core = await import("../../src/lib/db/core.ts");
    core.resetDbInstance();
    const { createCombo } = await import("../../src/lib/db/combos.ts");
    const { createProviderNode } = await import("../../src/lib/db/providers.ts");
    const route = await import("../../src/app/api/v1/audio/transcriptions/route.ts");

    const origFetch = globalThis.fetch;
    try {
      await createProviderNode({
        id: "openai-compatible-stt-empty-test",
        type: "openai-compatible",
        name: "Silent STT",
        prefix: "silentstt",
        apiType: "audio-transcriptions",
        baseUrl: "http://localhost:9001/v1",
      } as Parameters<typeof createProviderNode>[0]);

      await createCombo({
        name: "stt-silent-test",
        strategy: "priority",
        models: [{ provider: "silentstt", model: "nova-3" }],
      } as Parameters<typeof createCombo>[0]);

      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ text: "" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })) as typeof fetch;

      const dataLen = 1600;
      const wav = Buffer.alloc(44 + dataLen);
      wav.write("RIFF", 0, "ascii");
      wav.writeUInt32LE(36 + dataLen, 4);
      wav.write("WAVE", 8, "ascii");
      wav.write("fmt ", 12, "ascii");
      wav.writeUInt32LE(16, 16);
      wav.writeUInt16LE(1, 20);
      wav.writeUInt16LE(1, 22);
      wav.writeUInt32LE(16000, 24);
      wav.writeUInt32LE(32000, 28);
      wav.writeUInt16LE(2, 32);
      wav.writeUInt16LE(16, 34);
      wav.write("data", 36, "ascii");
      wav.writeUInt32LE(dataLen, 40);

      const fd = new FormData();
      fd.set("model", "stt-silent-test");
      fd.set("file", new Blob([wav], { type: "audio/wav" }), "silence.wav");
      const req = new Request("http://localhost/v1/audio/transcriptions", {
        method: "POST",
        body: fd,
      });

      const res = await route.POST(req);
      const bodyText = await res.text();
      assert.equal(res.status, 200, `expected 200 for silent STT chunk, got ${res.status}: ${bodyText}`);
      assert.deepEqual(JSON.parse(bodyText), { text: "" });
    } finally {
      globalThis.fetch = origFetch;
      core.resetDbInstance();
      if (prevDataDir === undefined) delete process.env.DATA_DIR;
      else process.env.DATA_DIR = prevDataDir;
      if (prevSecret === undefined) delete process.env.API_KEY_SECRET;
      else process.env.API_KEY_SECRET = prevSecret;
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

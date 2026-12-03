const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const vm = require("node:vm");

const page = readFileSync(join(__dirname, "../flash880.html"), "utf8");
const script = page.match(/<script>([\s\S]+?)<\/script>/)[1];

function radio(model, respond) {
  const elements = {};
  for (const [, id] of page.matchAll(/id="(\w+)"/g)) {
    elements[id] = {
      files: [], textContent: "",
      addEventListener(event, fn) { this[event] = fn; },
      append(text) { this.textContent += text; },
    };
  }
  elements.modelSelect.value = model;
  const frames = [];
  let input;
  let closed = false;
  let signalsSet = false;
  const port = {
    async open(options) {
      assert.equal(options.baudRate, 115200);
      this.readable = new ReadableStream({ start(controller) { input = controller; } });
      this.writable = new WritableStream({
        write(frame) {
          assert.equal(signalsSet, model === "uv98cn");
          frames.push(frame);
          const reply = respond(frames.length, frame);
          if (reply?.length) input.enqueue(Uint8Array.from(reply));
        },
      });
    },
    async setSignals(signals) {
      assert.equal(signals.dataTerminalReady, true);
      assert.equal(signals.requestToSend, false);
      signalsSet = true;
    },
    async close() { closed = true; },
  };
  vm.runInNewContext(script, {
    document: { getElementById: id => elements[id], createTextNode: text => text },
    navigator: { serial: { requestPort: async () => port } },
    Uint8Array, DataView, performance, setTimeout, clearTimeout,
  });
  async function run(image) {
    await elements.connectButton.click();
    if (image) {
      elements.firmwareFile.files = [{ size: image.length, arrayBuffer: async () => Uint8Array.from(image).buffer }];
      await elements.flashButton.click();
    } else {
      await elements.probeButton.click();
    }
    return elements.statusText.textContent;
  }
  return { frames, run, elements, closed: () => closed };
}

for (const [model, check, count] of [["rt880", 0xd3, 2], ["uv98", 0x81, 2], ["uv98cn", 0xc4, 3]]) {
  test(model + " probe sends only acknowledged connect frames", async () => {
    const r = radio(model, () => [6]);
    assert.match(await r.run(), /Handshake acknowledged/);
    assert.equal(r.frames.length, count);
    for (const f of r.frames) assert.deepEqual([...f], [0x39, 0x33, 5, 0x10, check]);
    assert.ok(r.closed());
  });
}

test("CN initial silence retries once and a NAK stops before update", async () => {
  const r = radio("uv98cn", n => [[], [0, 6], [255]][n - 1]);
  assert.match(await r.run(), /Connect 2\/3 expected 06, received FF/);
  assert.equal(r.frames.length, 3);
  assert.ok(r.closed());
});

test("legacy final ACK may arrive with the last block ACK", async () => {
  for (const [model, check] of [["rt880", 0x18], ["uv98", 0xc6]]) {
    const r = radio(model, n => n === 4 ? [6, 6] : [6]);
    assert.match(await r.run([1, 2, 3]), /Finished Okay/);
    assert.deepEqual([...r.frames[2]], [0x39, 0x33, 5, 0x55, check]);
    assert.equal(r.frames.length, 4);
    assert.equal(r.frames[3].length, 1028);
  }
});

test("CN sends the full zero-padded image and tolerates a silent final block", async () => {
  const image = Uint8Array.from({ length: 75001 }, (_, i) => (i >> 13) + i);
  image.set([0xd0, 0x96, 0, 0x20, 0xc1, 0x2a, 0, 8]);
  const r = radio("uv98cn", n => n === 250 ? [] : [6]);
  assert.match(await r.run(image), /246 blocks sent; final block unconfirmed/);
  assert.deepEqual([...r.frames[3]], [0x39, 0x33, 5, 0x55, 9]);
  assert.equal(r.frames.length, 250);
  const padded = new Uint8Array(251904);
  padded.set(image);
  for (const [i, frame] of r.frames.slice(4).entries()) {
    const offset = i * 1024;
    assert.equal(frame.length, 1028);
    assert.deepEqual([...frame.slice(0, 3)], [0x57, (offset >> 8) & 255, offset & 255]);
    assert.deepEqual(frame.subarray(3, -1), padded.subarray(offset, offset + 1024));
    assert.equal(frame.at(-1), frame.slice(0, -1).reduce((a, b) => a + b, 0x43) & 255);
  }
});

test("invalid CN image fails before opening the port", async () => {
  const r = radio("uv98cn", () => [6]);
  assert.match(await r.run([0, 0, 0, 0]), /Expected an application BIN/);
  assert.equal(r.frames.length, 0);
  assert.ok(!r.closed());
});

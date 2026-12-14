// Unit tests for frontend/js/blob_base64.js (SykiBlob.blobToBase64)
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SykiBlob = require('./blob_base64.js');

async function main() {
  // 1. CommonJS export & browser global attachment
  assert.equal(typeof SykiBlob.blobToBase64, 'function', 'CommonJS export must expose blobToBase64');
  {
    const src = fs.readFileSync(path.join(__dirname, 'blob_base64.js'), 'utf8');
    const win = {};
    vm.runInNewContext(src, { window: win });
    assert.ok(win.SykiBlob && typeof win.SykiBlob.blobToBase64 === 'function', 'Browser global window.SykiBlob.blobToBase64 must be attached');
  }

  // 2. Valid data URL strips prefix after first comma
  {
    let receivedBlob = null;
    class ValidReader {
      readAsDataURL(blob) {
        receivedBlob = blob;
        this.result = 'data:audio/webm;base64,SGVsbG8sIHdvcmxkIQ==';
        this.onload();
      }
    }
    const fakeBlob = { size: 13 };
    const b64 = await SykiBlob.blobToBase64(fakeBlob, ValidReader);
    assert.equal(receivedBlob, fakeBlob);
    assert.equal(b64, 'SGVsbG8sIHdvcmxkIQ==');
  }

  // 3. Data URL missing comma returns raw payload intact (idx >= 0 guard)
  {
    class NoCommaReader {
      readAsDataURL() {
        this.result = 'RAW_BASE64_WITHOUT_PREFIX';
        this.onload();
      }
    }
    const b64 = await SykiBlob.blobToBase64({}, NoCommaReader);
    assert.equal(b64, 'RAW_BASE64_WITHOUT_PREFIX');
  }

  // 4. Empty result resolves to empty string
  {
    class EmptyReader {
      readAsDataURL() {
        this.result = null;
        this.onload();
      }
    }
    const b64 = await SykiBlob.blobToBase64({}, EmptyReader);
    assert.equal(b64, '');
  }

  // 5. FileReader constructor throwing synchronously rejects cleanly
  {
    class ThrowingCtorReader {
      constructor() {
        throw new Error('ctor boom');
      }
    }
    await assert.rejects(
      () => SykiBlob.blobToBase64({}, ThrowingCtorReader),
      /ctor boom/
    );
  }

  // 6. readAsDataURL throwing synchronously rejects cleanly
  {
    class ThrowingReadReader {
      readAsDataURL() {
        throw new Error('readAsDataURL boom');
      }
    }
    await assert.rejects(
      () => SykiBlob.blobToBase64({}, ThrowingReadReader),
      /readAsDataURL boom/
    );
  }

  // 7. onerror rejects with reader.error when present, or fallback Error('read failed')
  {
    const errObj = new Error('disk read failure');
    class ErrorWithObjReader {
      readAsDataURL() {
        this.error = errObj;
        this.onerror();
      }
    }
    await assert.rejects(
      () => SykiBlob.blobToBase64({}, ErrorWithObjReader),
      (err) => err === errObj
    );

    class ErrorWithoutObjReader {
      readAsDataURL() {
        this.error = null;
        this.onerror();
      }
    }
    await assert.rejects(
      () => SykiBlob.blobToBase64({}, ErrorWithoutObjReader),
      /read failed/
    );
  }

  // 8. Missing FileReader rejects cleanly
  {
    const src = fs.readFileSync(path.join(__dirname, 'blob_base64.js'), 'utf8');
    const win = {};
    vm.runInNewContext(src, { window: win });
    await assert.rejects(
      () => win.SykiBlob.blobToBase64({}),
      /FileReader unavailable/
    );
  }

  console.log('PASS: blob_base64_test (exports, valid data URL, missing comma, ctor/read throws, onerror & missing FileReader verified)');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

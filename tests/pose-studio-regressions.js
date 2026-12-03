const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('playwright');

const source = path.join(__dirname, '..', 'src');
const fixture = fs.readFileSync(path.join(__dirname, 'fixtures', 'mk1.png'));

(async () => {
  const browser = await chromium.launch({executablePath: process.env.CHROME_PATH});
  try {
    const context = await browser.newContext({serviceWorkers: 'block', reducedMotion: 'reduce'});
    const page = await context.newPage();
    const errors = [];
    const requests = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      localStorage.setItem('wbCfg', JSON.stringify({
        prov: 'openai', key: 'fixture-only', base: '', model: '',
        field: 'image[]', proto: 'edits', proxy: false
      }));
      localStorage.setItem('wbPl', 'en');
      localStorage.setItem('introX', '1');
    });
    await page.route('**/*', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (request.method() === 'POST' && url.hostname === 'api.openai.com') {
        const contentType = request.headers()['content-type'];
        const form = contentType?.includes('multipart')
          ? await new Response(request.postDataBuffer(), {headers: {'content-type': contentType}}).formData()
          : null;
        const images = form?.getAll('image[]') || [];
        const prompt = form?.get('prompt') || '';
        requests.push({images: images.map(image => ({type: image.type, size: image.size})), prompt});
        return route.fulfill({json: {data: [{b64_json: fixture.toString('base64')}] }});
      }
      if (url.hostname !== 'posewear.test') return route.abort();
      const file = url.pathname.slice(1) || 'index.html';
      if (file.endsWith('.json')) return route.fulfill({json: []});
      const filePath = path.join(source, file);
      return fs.existsSync(filePath) ? route.fulfill({path: filePath}) : route.fulfill({status: 404, body: ''});
    });

    await page.goto('http://posewear.test/#studio');
    await page.waitForFunction(() => window.WB && window.APP);
    const library = await page.evaluate(() => {
      const setup = {
        version: 1,
        joints: {spine: {x: 0.1, y: 0.2, z: 0.3}},
        shape: {height: 100, torso: 100, arms: 100, legs: 100, shoulders: 100, hips: 100, muscle: 100, head: 100, hands: 100, feet: 100},
        lights: {preset: 'studio', key: 100, fill: 55, rim: 45},
        root: {x: 0, z: 0, rotation: 0},
        camera: {yaw: 0, pitch: 0, distance: 5.5},
        promptHint: ''
      };
      const id = PoseWearPoseStudio.savePose('Saved setup', setup);
      const loaded = PoseWearPoseStudio.loadPose(id).name;
      PoseWearPoseStudio.renamePose('Renamed setup');
      const renamed = PoseWearPoseStudio.listPoses()[0].name;
      const removed = PoseWearPoseStudio.deletePose(id);
      const originalSetItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function(key, value) {
        if (key === 'wbPoseLibrary') throw new DOMException('quota', 'QuotaExceededError');
        return originalSetItem.call(this, key, value);
      };
      let quotaError = '';
      try { PoseWearPoseStudio.savePose('Quota setup', setup); }
      catch (error) { quotaError = error.name; }
      finally { Storage.prototype.setItem = originalSetItem; }
      return {loaded, renamed, removed, count: PoseWearPoseStudio.listPoses().length, quotaError};
    });
    assert.deepEqual(library, {
      loaded: 'Saved setup',
      renamed: 'Renamed setup',
      removed: true,
      count: 0,
      quotaError: 'QuotaExceededError'
    });

    const added = await page.evaluate(async base64 => {
      const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0));
      const image = new Blob([bytes], {type: 'image/png'});
      const result = await WB.addPoseImage(image, {
        name: 'Procedural test pose',
        promptHint: 'soft side light',
        source: 'posewear-3d',
        poseStudio: {version: 1, shape: {height: 100}}
      });
      const pose = WB._W.poses[0];
      return {
        result,
        type: pose.blob.type,
        name: pose.name,
        prompt: WB.formatPrompt('sd'),
        boardCard: document.querySelector('#wbBoardCards .board-card')?.dataset.slot
      };
    }, fixture.toString('base64'));
    assert.equal(added.result, true);
    assert.equal(added.type, 'image/jpeg');
    assert.equal(added.name, 'Procedural test pose');
    assert.match(added.prompt, /rendered 3D pose reference/);
    assert.match(added.prompt, /soft side light/);
    assert.equal(added.boardCard, 'pose');

    const generation = await page.evaluate(async () => {
      const result = await WB.quick({n: 1});
      const [record] = await WB.db.hist();
      return {
        completed: result.got.length === 1,
        historyBlob: record.inputs.poses[0].blob instanceof Blob,
        historyName: record.inputs.poses[0].name,
        historyHint: record.inputs.poses[0].promptHint
      };
    });
    assert.deepEqual(generation, {
      completed: true,
      historyBlob: true,
      historyName: 'Procedural test pose',
      historyHint: 'soft side light'
    });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].images.length, 1);
    assert.equal(requests[0].images[0].type, 'image/jpeg');
    assert.match(requests[0].prompt, /rendered 3D pose reference/);

    const restored = await page.evaluate(async () => {
      const [record] = await WB.db.hist();
      await WB.restoreRecord(record);
      const pose = WB._W.poses[0];
      return [pose.name, pose.blob.type, pose.promptHint, document.querySelector('#wbPrompt').value];
    });
    assert.equal(restored[0], 'Procedural test pose');
    assert.equal(restored[1], 'image/jpeg');
    assert.equal(restored[2], 'soft side light');
    assert.match(restored[3], /rendered 3D pose reference/);
    assert.deepEqual(errors, []);
    console.log('Pose Studio: export integration, generation input and history restore passed');
    await context.close();
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

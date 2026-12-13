import assert from 'node:assert/strict';
import { allocateOutputStems, parseArgs } from '../src/main.ts';

assert.equal(parseArgs(['page.png']).parallel, 1);
assert.equal(parseArgs(['page.png', '--parallel', '4']).parallel, 4);
assert.equal(parseArgs(['page.png', '--max-tokens', '2048']).maxTokens, 2048);
assert.equal(parseArgs(['page.png', '--port', '65535']).port, 65535);

for (const [option, value] of [
  ['--parallel', 'NaN'],
  ['--parallel', '0'],
  ['--parallel', '1.5'],
  ['--parallel', '9007199254740992'],
  ['--max-tokens', 'NaN'],
  ['--max-tokens', '0'],
  ['--max-tokens', '1.5'],
  ['--port', '0'],
  ['--port', '65536'],
  ['--port', '1.5'],
]) {
  assert.throws(() => parseArgs(['page.png', option, value]), `${option} ${value} should be rejected`);
}

assert.deepEqual(
  allocateOutputStems(['C:\\a\\scan.png', 'C:\\b\\scan.jpg', 'C:\\b\\other.png']),
  ['scan-a', 'scan-b', 'other']
);
assert.deepEqual(allocateOutputStems(['C:\\a\\scan.png', 'C:\\a\\scan.png']), ['scan-a', 'scan-a-2']);
assert.deepEqual(allocateOutputStems(['C:\\a\\Page.png', 'C:\\b\\page.png']), ['Page-a', 'page-b']);

console.log('CLI 参数与导出命名通过');

import test from 'node:test';
import assert from 'node:assert/strict';
import {receiverPairUrl,receiverCodeFromUrl,qrSvg} from '../public/qr-pairing.js';
test('receiver QR is canonical, code-only, origin-bound and never an action',()=>{
  const origin='https://pc.example.test',url=receiverPairUrl(origin,'012345');
  assert.equal(url,origin+'/?page=drop#receiver=012345');
  assert.equal(receiverCodeFromUrl(url,origin),'012345');
  for(const bad of ['https://other.example.test/?page=drop#receiver=012345',origin+'/receive?page=drop#receiver=012345',origin+'/?page=drop&chosen=x#receiver=012345',origin+'/?page=drop#receiver=012345&send=1',origin+'/?page=drop#receiver=123',origin+'/?page=drop#receiver=%30%31%32%33%34%35','javascript:alert(1)','https://user@pc.example.test/?page=drop#receiver=012345'])assert.equal(receiverCodeFromUrl(bad,origin),null,bad);
  assert.throws(()=>receiverPairUrl(origin,'12345'));
  assert.throws(()=>receiverPairUrl(origin+'/bad','123456'));
});
test('local QR renderer uses numeric geometry and a quiet zone',()=>{
  const url=receiverPairUrl('http://127.0.0.1:4173','123456'),svg=qrSvg(url);
  assert.match(svg,/^<svg class="qr-symbol" viewBox="0 0 \d+ \d+"/);
  assert.match(svg,/<path d="M4 4h1v1h-1z/);
  assert(!svg.includes(url));
  assert.equal(qrSvg(url),svg);
  assert.notEqual(qrSvg(receiverPairUrl('http://127.0.0.1:4173','123457')),svg);
  assert.throws(()=>qrSvg('javascript:alert(1)'));
  assert.throws(()=>qrSvg('https://x.test/'+'x'.repeat(513)));
});

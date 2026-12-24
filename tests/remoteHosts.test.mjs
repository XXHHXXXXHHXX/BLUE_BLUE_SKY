/**
 * 远程分析主机：只读主机写操作防护单测（node:test，零依赖）
 *
 * 规则：vmcore 存档机是只读的——任何写类命令、输出重定向写都必须被拦截，
 * 否则 AI 可能误改共享的 crash 归档。这里只校验纯函数 isReadOnlyViolation。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { isReadOnlyViolation } from '../src/server/ai/remoteHosts.ts';

test('读类命令放行', () => {
  for (const cmd of [
    'ls -la /data',
    'cat /data/vmlinux/xxx',
    'grep -n "hard LOCKUP" /data/x/vmcore-dmesg.txt',
    'head -100 /data/x/dmesg',
    'crash /data/vmlinux /data/vmcore -c "bt -a"',
    'find /data -name vmlinux',
    'du -sh /data',
  ]) {
    assert.equal(isReadOnlyViolation(cmd).violate, false, cmd);
  }
});

test('写类命令拦截', () => {
  for (const cmd of [
    'rm -rf /data/x',
    'mv a b',
    'cp a b',
    'mkdir /data/new',
    'touch /data/x',
    'dd if=/dev/zero of=/data/x',
    'chmod 777 /data/x',
    'gcc -o a a.c',
    'python3 x.py',
    'bash x.sh',
  ]) {
    assert.equal(isReadOnlyViolation(cmd).violate, true, cmd);
  }
});

test('输出重定向写拦截，但 /dev/null 与 fd 复制放行', () => {
  assert.equal(isReadOnlyViolation('echo hi > /data/out.txt').violate, true);
  assert.equal(isReadOnlyViolation('cat a >> /data/out.txt').violate, true);
  assert.equal(isReadOnlyViolation('ls > /dev/null').violate, false);
  assert.equal(isReadOnlyViolation('cat a 2>&1').violate, false);
});

test('awk/perl 比较符 >= >>= 不误判为输出重定向', () => {
  // 实测：蓝天分析 dmesg 时 awk '$3 >= 10' 被误判成重定向写，逼得改写命令。
  assert.equal(isReadOnlyViolation("awk '$3 >= 10 {print $1}' /data/f.txt").violate, false);
  assert.equal(isReadOnlyViolation("awk '$4 >>= 2' f").violate, false);
  assert.equal(isReadOnlyViolation("grep -n x20 f | awk '$1>=100'").violate, false);
});

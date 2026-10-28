'use strict'
/**
 * 路径规则表：判定粒度到「路径 × 操作」，且规则只表达例外。
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const os = require('node:os')
const path = require('node:path')
const { load } = require('./helpers/load-ts.cjs')

const rules = load('src/main/sandbox/fileRules.ts', { os, path })
const { matchFileRule, PRESET_FILE_RULES } = rules

const home = (p) => path.join(os.homedir(), p)

test('私钥目录：连读都要问', () => {
  assert.equal(matchFileRule(home('.ssh/id_rsa'), 'read').verdict, 'ask')
  assert.equal(matchFileRule(home('.ssh'), 'read').verdict, 'ask')
  assert.equal(matchFileRule(home('.ssh'), 'delete').verdict, 'ask')
})

test('凭据目录：读允许，改和删要问（读配置是日常，改它才是事故）', () => {
  assert.equal(matchFileRule(home('.aws/config'), 'read').verdict, 'allow')
  assert.equal(matchFileRule(home('.aws/config'), 'write').verdict, 'ask')
  assert.equal(matchFileRule(home('.kube/config'), 'delete').verdict, 'ask')
})

test('任意位置的 .env 与 .env.* 都要问（密钥不看它在不在项目里）', () => {
  assert.equal(matchFileRule('D://proj//.env', 'read').verdict, 'ask')
  assert.equal(matchFileRule('D://proj//.env.local', 'read').verdict, 'ask')
  assert.equal(matchFileRule('/proj/.env.production', 'write').verdict, 'ask')
})

test('私钥文件按扩展名与文件名前缀识别', () => {
  assert.equal(matchFileRule('D://certs//server.pem', 'read').verdict, 'ask')
  assert.equal(matchFileRule('D://x//id_ed25519', 'read').verdict, 'ask')
  assert.equal(matchFileRule('D://x//app.key', 'read').verdict, 'ask')
})

test('浏览器密码库按文件名识别', () => {
  assert.equal(matchFileRule('C://Users//a//AppData//Local//Chrome//User Data\\Default\\Login Data', 'read').verdict, 'ask')
  assert.equal(matchFileRule('C://x//key4.db', 'read').verdict, 'ask')
})

test('普通文件不命中任何规则 → null（交给沙箱范围决定）', () => {
  assert.equal(matchFileRule('D://proj//src//main.ts', 'read'), null)
  assert.equal(matchFileRule('D://proj//README.md', 'write'), null)
  assert.equal(matchFileRule('D://logs//app.log', 'read'), null)
})

test('目录规则覆盖子项，但不会误伤同前缀的兄弟目录', () => {
  assert.equal(matchFileRule(home('.aws/credentials'), 'write').verdict, 'ask')
  assert.equal(matchFileRule(home('.awsomething/x'), 'write'), null)
})

test('用户规则可以覆盖同特异度的内建规则（后加入的赢）', () => {
  const custom = [
    ...PRESET_FILE_RULES,
    {
      id: 'u-1',
      match: { kind: 'basename', name: '.env' },
      read: 'allow',
      write: 'allow',
      delete: 'allow',
      note: '我自己项目里的 .env 随便读'
    }
  ]
  assert.equal(matchFileRule('D://proj//.env', 'read', PRESET_FILE_RULES).verdict, 'ask')
  assert.equal(matchFileRule('D://proj//.env', 'read', custom).verdict, 'allow')
})

test('更具体的规则优先于更宽泛的（目录 > 文件名 > 扩展名）', () => {
  const custom = [
    { id: 'wide', match: { kind: 'suffix', suffix: '.key' }, read: 'ask', write: 'ask', delete: 'ask', note: '所有 .key' },
    { id: 'narrow', match: { kind: 'basename', name: 'public.key' }, read: 'allow', write: 'allow', delete: 'allow', note: '这个是公开的' }
  ]
  assert.equal(matchFileRule('D://x//a.key', 'read', custom).verdict, 'ask')
  assert.equal(matchFileRule('D://x//public.key', 'read', custom).verdict, 'allow')
})

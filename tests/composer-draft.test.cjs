'use strict'
/**
 * 输入框草稿生命周期单测。
 *
 * <p>草稿是「发送失败后把用户写的东西还回去」的唯一载体，失效方式全是静默的：
 * 归属错了 → 草稿填进别的会话；过期没判 → 半夜突然冒回输入框；
 * 取走没清 → 同一个草稿被回填两次（用户看到重复文本）。
 * 这三种都没法靠手点稳定复现，只能靠单测。</p>
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { load } = require('./helpers/load-ts.cjs')

function freshStore() {
  return load('src/renderer/src/stores/composerStore.ts', { zustand: require('zustand') }, {})
}

const draft = (over = {}) => ({
  conversationId: 7,
  text: '没发出去的话',
  attachments: [],
  at: Date.now(),
  ...over
})

test('留稿后同一会话能取回，且取回即清空（不会被回填两次）', () => {
  const m = freshStore()
  const store = m.useComposerStore
  store.getState().keepComposerDraft(draft())

  const taken = store.getState().takeComposerDraft(7)
  assert.equal(taken.text, '没发出去的话')
  assert.equal(store.getState().composerDraft, null, '取走必须清空')
  assert.equal(store.getState().takeComposerDraft(7), null, '第二次取不到')
})

test('归属别的会话时取不到，也不消耗草稿', () => {
  const m = freshStore()
  const store = m.useComposerStore
  store.getState().keepComposerDraft(draft({ conversationId: 7 }))

  assert.equal(store.getState().takeComposerDraft(8), null)
  assert.ok(store.getState().composerDraft, '别人的草稿不能被顺手吃掉')
  assert.equal(store.getState().takeComposerDraft(7)?.text, '没发出去的话')
})

test('超过 TTL 的草稿就地作废', () => {
  const m = freshStore()
  const store = m.useComposerStore
  store.getState().keepComposerDraft(
    draft({ at: Date.now() - m.COMPOSER_DRAFT_TTL_MS - 1 })
  )

  assert.equal(store.getState().takeComposerDraft(7), null)
  assert.equal(store.getState().composerDraft, null, '过期草稿不该继续挂着')
})

test('刚好到 TTL 边界仍算有效（严格大于才作废）', () => {
  const m = freshStore()
  const store = m.useComposerStore
  store.getState().keepComposerDraft(draft({ at: Date.now() - m.COMPOSER_DRAFT_TTL_MS }))

  assert.ok(store.getState().takeComposerDraft(7), '边界值应当仍可取回')
})

test('新草稿覆盖旧草稿（同一时刻只有一个待回填项）', () => {
  const m = freshStore()
  const store = m.useComposerStore
  store.getState().keepComposerDraft(draft({ text: '旧' }))
  store.getState().keepComposerDraft(draft({ text: '新' }))

  assert.equal(store.getState().takeComposerDraft(7)?.text, '新')
})

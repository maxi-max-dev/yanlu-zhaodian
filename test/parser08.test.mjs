import test from 'node:test'
import assert from 'node:assert/strict'
import { readClues } from '../src/engine.js'
import { clueSignature } from '../src/session.js'

test('生煎保留包子大类，精细原词给下游优先搜', () => {
  const c = readClues('好像卖生煎')
  assert.equal(c.food, '包子')
  assert.equal(c.foodTerm, '生煎')
})

test('抄手保留馄饨大类，原词是抄手', () => {
  const c = readClues('那家卖抄手')
  assert.equal(c.food, '馄饨')
  assert.equal(c.foodTerm, '抄手')
})

test('云吞面整词作原词，不拆成只剩云吞', () => {
  const c = readClues('想找云吞面')
  assert.equal(c.food, '馄饨')
  assert.equal(c.foodTerm, '云吞面')
})

test('炸酱面是面馆大类，原词是炸酱面', () => {
  const c = readClues('卖炸酱面的')
  assert.equal(c.food, '面馆')
  assert.equal(c.foodTerm, '炸酱面')
})

test('小笼是包子大类，原词是小笼', () => {
  const c = readClues('巷子里卖小笼')
  assert.equal(c.food, '包子')
  assert.equal(c.foodTerm, '小笼')
})

test('药店对面不是面馆', () => {
  const c = readClues('药店对面')
  assert.equal(c.food, null)
  assert.equal(c.foodTerm, null)
  assert.equal(c.landmark, '药店')
  assert.equal(c.relation, '对面')
  assert.equal(c.origin, null)
})

test('在药店的对面不吃掉已经说出的起点', () => {
  const c = readClues('从人民广场出来，在药店的对面')
  assert.equal(c.origin, '人民广场')
  assert.equal(c.landmark, '药店')
  assert.equal(c.relation, '对面')
  assert.equal(c.food, null)
  assert.equal(c.direction, null)
  assert.equal(c.meters, null)
})

test('就在刚才那家药房对面：地标是药店，不另造起点', () => {
  const c = readClues('从人民广场出来。就在刚才那家药房对面')
  assert.equal(c.origin, '人民广场')
  assert.equal(c.landmark, '药店')
  assert.equal(c.relation, '对面')
  assert.equal(c.food, null)
})

test('没招牌、地图上搜不到算未收录', () => {
  const a = readClues('没招牌的')
  assert.equal(a.unlisted, true)
  assert.equal(a.food, null)
  const b = readClues('地图上搜不到')
  assert.equal(b.unlisted, true)
  assert.equal(b.relation, null)
})

test('不是对面，是旁边：改口以后说为准', () => {
  const c = readClues('在药店对面。不是对面，是旁边')
  assert.equal(c.relation, '旁边')
  assert.equal(c.landmark, '药店')
  assert.equal(c.food, null)
})

test('三四百米取中点，不把四当成方向', () => {
  const c = readClues('从黑芝麻胡同小学东门出来，走三四百米')
  assert.equal(c.origin, '黑芝麻胡同小学')
  assert.equal(c.direction, null)
  assert.equal(c.meters, 350)
})

test('商店没收录', () => {
  const c = readClues('从人民广场出来，那家商店没收录')
  assert.equal(c.origin, '人民广场')
  assert.equal(c.unlisted, true)
  assert.equal(c.food, null)
  assert.equal(c.relation, null)
})

test('改口后品类原词和相对位置写进签名', () => {
  const before = readClues('从人民广场出来，在药店对面，卖生煎')
  const after = readClues('从人民广场出来，在药店对面，卖生煎。不对，不是对面，是旁边，卖抄手')
  assert.equal(before.origin, '人民广场')
  assert.equal(before.relation, '对面')
  assert.equal(before.foodTerm, '生煎')
  assert.equal(after.origin, '人民广场')
  assert.equal(after.relation, '旁边')
  assert.equal(after.food, '馄饨')
  assert.equal(after.foodTerm, '抄手')
  assert.equal(after.landmark, '药店')
  assert.notEqual(clueSignature(before, null), clueSignature(after, null))
  const again = clueSignature(readClues('从人民广场出来，在药店对面，卖生煎'), null)
  assert.equal(clueSignature(before, null), again)
})

test('自然口语末尾的同类后缀不覆盖具体品类，明确更正则覆盖', () => {
  assert.equal(readClues('卖炸酱面的那家面馆').foodTerm, '炸酱面')
  assert.equal(readClues('想吃炸酱面。不对，改成面馆').foodTerm, null)
})
test('多种说法都能进入未收录流程', () => {
  for (const s of ['这个摊子没有被高德收录','地图上查不到这家店','那个摊不在地图上','高德没收录']) assert.ok(readClues(s).unlisted, s)
})

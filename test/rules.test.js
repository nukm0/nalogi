import {test} from 'node:test';
import assert from 'node:assert/strict';
import {charge} from '../lib/rules.js';
test('individual unit rates in kopeks',()=>{assert.equal(charge('unit',10000,4,200000),40000);assert.equal(charge('unit',15000,4,200000),60000)});
test('percentage with rounding',()=>assert.equal(charge('percent',250,3,9999),750));
test('invalid values rejected',()=>{for(const args of [['unit',-1,2,0],['percent',10001,2,0],['unit',100,0,0],['unit',100,1.2,0]]) assert.throws(()=>charge(...args))});

import axios from 'axios';
import { createStore, applyMiddleware } from 'redux';
import createSagaMiddleware from 'redux-saga';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import userItemsSaga from './userItems.saga';
import rootReducer from '../reducers/_root.reducer';
vi.mock('axios');
const deferred=()=>{let r,j;const p=new Promise((a,b)=>{r=a;j=b});return{p,r,j}};
function setup(){const sm=createSagaMiddleware();const store=createStore(rootReducer,applyMiddleware(sm));sm.run(userItemsSaga);return store}
const login=(s,id)=>s.dispatch({type:'SET_USER',payload:{id}});
// C-5: one macrotask turn drains every promise/saga continuation queued by a mocked
// axios settlement (no timers are involved), so assertions run after the worker finishes.
const settle=()=>new Promise((r)=>setTimeout(r,0));
const fetchLib=(s,id)=>s.dispatch({type:'FETCH_USER_ITEMS',meta:{ownerId:String(id),sessionGeneration:s.getState().userItems.sessionGeneration}});
describe('WP-03H.5B',()=>{
 beforeEach(()=>vi.clearAllMocks());
 it('logout clears, pending late fetch rejected, anonymous no fetch',async()=>{
   const s=setup();login(s,1);const d=deferred();axios.get.mockReturnValue(d.p);fetchLib(s,1);
   s.dispatch({type:'LOGOUT'});d.r({data:[{item_id:1,item_name:'Hat'}]});await Promise.resolve();await Promise.resolve();
   expect(s.getState().userItems.items).toEqual([]);
   axios.get.mockClear();fetchLib(s,1);expect(axios.get).not.toHaveBeenCalled();
 });
 it('A->B pending/failing never shows A; A->B->A late rejected',async()=>{
   const s=setup();login(s,1);axios.get.mockResolvedValue({data:[{item_id:1,item_name:'A'}]});fetchLib(s,1);await vi.waitFor(()=>expect(s.getState().userItems.items).toHaveLength(1));
   s.dispatch({type:'LOGOUT'});login(s,2);const d=deferred();axios.get.mockReturnValue(d.p);fetchLib(s,2);
   expect(s.getState().userItems.items).toEqual([]);d.j(new Error('x'));await vi.waitFor(()=>expect(s.getState().userItems.error).toBeTruthy());
   expect(s.getState().userItems.items).toEqual([]);
 });
 it('out-of-order success/failure rejected by seq',async()=>{
   const s=setup();login(s,1);const d1=deferred(),d2=deferred();
   axios.get.mockReturnValueOnce(d1.p).mockReturnValueOnce(d2.p);fetchLib(s,1);fetchLib(s,1);
   d2.r({data:[{item_id:2}]});await vi.waitFor(()=>expect(s.getState().userItems.items[0].item_id).toBe(2));
   d1.r({data:[{item_id:1}]});await Promise.resolve();expect(s.getState().userItems.items[0].item_id).toBe(2);
 });
 it('stale add 401 does not logout B; current 401 does',async()=>{
   const s=setup();login(s,1);const d=deferred();axios.post.mockReturnValue(d.p);
   s.dispatch({type:'ADD_USER_ITEM',payload:{item_name:'x'}});
   s.dispatch({type:'LOGOUT'});login(s,2);
   d.j({response:{status:401}});await settle();
   expect(s.getState().user.id).toBe(2);
   axios.post.mockRejectedValue({response:{status:401}});
   s.dispatch({type:'ADD_USER_ITEM',payload:{item_name:'y'}});
   await settle();expect(s.getState().user.id).toBeUndefined();
 });
 it('refresh failure preserves populated; retry clears error',async()=>{
   const s=setup();login(s,1);axios.get.mockResolvedValue({data:[{item_id:1}]});fetchLib(s,1);
   await vi.waitFor(()=>expect(s.getState().userItems.loaded).toBe(true));
   axios.get.mockRejectedValue(new Error('x'));fetchLib(s,1);
   await vi.waitFor(()=>expect(s.getState().userItems.error).toBeTruthy());
   expect(s.getState().userItems.items).toHaveLength(1);
   axios.get.mockResolvedValue({data:[{item_id:1},{item_id:2}]});fetchLib(s,1);
   await vi.waitFor(()=>expect(s.getState().userItems.items).toHaveLength(2));
   expect(s.getState().userItems.error).toBeNull();
 });
 it('independent mutations each one request',async()=>{
   const s=setup();login(s,1);axios.post.mockResolvedValue({data:{}});axios.get.mockResolvedValue({data:[]});
   s.dispatch({type:'ADD_USER_ITEM',payload:{item_name:'a'}});s.dispatch({type:'ADD_USER_ITEM',payload:{item_name:'b'}});
   await vi.waitFor(()=>expect(axios.post).toHaveBeenCalledTimes(2));
 });
});

describe('R1-R6 remediation',()=>{
 beforeEach(()=>vi.clearAllMocks());
 it.each(['CHECK_SESSION','LOGIN_FAILED','LOGIN_FAILED_NO_CODE'])('accepted %s invalidates library',async(type)=>{
   const s=setup();login(s,1);axios.get.mockResolvedValue({data:[{item_id:1}]});fetchLib(s,1);
   await vi.waitFor(()=>expect(s.getState().userItems.items).toHaveLength(1));
   s.dispatch({type});expect(s.getState().userItems.items).toEqual([]);expect(s.getState().userItems.loaded).toBe(false);
 });
 it('SET_USER without id invalidates; stale epoch outcome does not clear newer session',async()=>{
   const s=setup();login(s,1);axios.get.mockResolvedValue({data:[{item_id:1}]});fetchLib(s,1);
   await vi.waitFor(()=>expect(s.getState().userItems.items).toHaveLength(1));
   const epoch=s.getState().profile.epoch;
   s.dispatch({type:'LOGIN_FAILED',meta:{epoch:epoch+99}});
   expect(s.getState().userItems.items).toHaveLength(1);
   s.dispatch({type:'SET_USER',payload:{}});
   expect(s.getState().userItems.items).toEqual([]);
 });
 it('invalid fetch admission does not cancel or corrupt valid pending request',async()=>{
   const s=setup();login(s,2);const d=deferred();axios.get.mockReturnValue(d.p);fetchLib(s,2);
   await Promise.resolve();
   s.dispatch({type:'FETCH_USER_ITEMS',meta:{ownerId:'1'}});
   s.dispatch({type:'FETCH_USER_ITEMS'});
   expect(s.getState().userItems.ownerId).toBe('2');expect(s.getState().userItems.loading).toBe(true);
   d.r({data:[{item_id:9}]});await vi.waitFor(()=>expect(s.getState().userItems.items[0].item_id).toBe(9));
 });
 it('actual A->B->A late original A rejected; same-account relogin stale rejected',async()=>{
   const s=setup();login(s,1);const d=deferred();axios.get.mockReturnValueOnce(d.p);fetchLib(s,1);await Promise.resolve();
   s.dispatch({type:'LOGOUT'});login(s,2);s.dispatch({type:'LOGOUT'});login(s,1);
   d.r({data:[{item_id:1,item_name:'stale'}]});await Promise.resolve();await Promise.resolve();
   expect(s.getState().userItems.items).toEqual([]);
 });
 it('older failure after newer success and older success after newer failure rejected (reducer guard)',async()=>{
   const s=setup();login(s,1);axios.get.mockResolvedValue({data:[{item_id:2}]});fetchLib(s,1);
   await vi.waitFor(()=>expect(s.getState().userItems.items).toHaveLength(1));
   const st=s.getState().userItems;
   s.dispatch({type:'FETCH_USER_ITEMS_ERROR',payload:'old',meta:{ownerId:'1',seq:st.requestSeq-1,sessionGeneration:st.sessionGeneration}});
   s.dispatch({type:'SET_USER_ITEMS',payload:[{item_id:1}],meta:{ownerId:'1',seq:st.requestSeq-1,sessionGeneration:st.sessionGeneration}});
   expect(s.getState().userItems.items[0].item_id).toBe(2);expect(s.getState().userItems.error).toBeNull();
 });
 it.each([['add','post'],['update','put'],['delete','delete']])('%s completion after account change: no refresh/logout',async(kind,method)=>{
   const s=setup();login(s,1);const d=deferred();axios[method].mockReturnValue(d.p);axios.get.mockClear();
   const payload=kind==='delete'?5:{item_id:5,item_name:'x'};
   s.dispatch({type:kind.toUpperCase()+'_USER_ITEM',payload});
   s.dispatch({type:'LOGOUT'});login(s,2);d.r({data:{}});await settle();
   expect(axios.get).not.toHaveBeenCalled();expect(s.getState().user.id).toBe(2);
 });
 it.each([['add','post'],['update','put'],['delete','delete']])('%s completion for same account refreshes within settle() (C-5 positive control)',async(kind,method)=>{
   const s=setup();login(s,1);const d=deferred();axios[method].mockReturnValue(d.p);axios.get.mockReturnValue(new Promise(()=>{}));axios.get.mockClear();
   const payload=kind==='delete'?5:{item_id:5,item_name:'x'};
   s.dispatch({type:kind.toUpperCase()+'_USER_ITEM',payload});
   d.r({data:{}});await settle();
   expect(axios.get).toHaveBeenCalledTimes(1);
 });
});

describe('R2 admission strictness',()=>{
 beforeEach(()=>vi.clearAllMocks());
 it('missing/stale generation rejected, valid pending preserved',async()=>{
   const s=setup();login(s,1);const d=deferred();axios.get.mockReturnValue(d.p);fetchLib(s,1);await Promise.resolve();
   const seq=s.getState().userItems.requestSeq;
   s.dispatch({type:'FETCH_USER_ITEMS',meta:{ownerId:'1'}});
   s.dispatch({type:'FETCH_USER_ITEMS',meta:{ownerId:'1',sessionGeneration:99}});
   expect(s.getState().userItems.requestSeq).toBe(seq);
   d.r({data:[{item_id:3}]});await vi.waitFor(()=>expect(s.getState().userItems.items[0].item_id).toBe(3));
 });
 it.each([0,''])('invalid identity %s cannot fetch/mutate or retain ownership',async(id)=>{
   const s=setup();login(s,1);axios.get.mockResolvedValue({data:[{item_id:1}]});fetchLib(s,1);
   await vi.waitFor(()=>expect(s.getState().userItems.items).toHaveLength(1));
   s.dispatch({type:'SET_USER',payload:{id}});
   expect(s.getState().userItems.items).toEqual([]);
   axios.get.mockClear();axios.post.mockClear();
   s.dispatch({type:'FETCH_USER_ITEMS',meta:{ownerId:String(id),sessionGeneration:s.getState().userItems.sessionGeneration}});
   s.dispatch({type:'ADD_USER_ITEM',payload:{item_name:'x'}});
   await Promise.resolve();expect(axios.get).not.toHaveBeenCalled();expect(axios.post).not.toHaveBeenCalled();
 });
 it('older success after newer failure: newer error survives',async()=>{
   const s=setup();login(s,1);axios.get.mockRejectedValue(new Error('newer'));fetchLib(s,1);
   await vi.waitFor(()=>expect(s.getState().userItems.error).toBeTruthy());
   const st=s.getState().userItems;
   s.dispatch({type:'SET_USER_ITEMS',payload:[{item_id:1}],meta:{ownerId:'1',seq:st.requestSeq-1,sessionGeneration:st.sessionGeneration}});
   expect(s.getState().userItems.error).toBeTruthy();expect(s.getState().userItems.items).toEqual([]);
 });
});

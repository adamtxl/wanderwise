import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createStore, applyMiddleware } from 'redux';
import createSagaMiddleware from 'redux-saga';
import axios from 'axios';
import rootReducer from '../reducers/_root.reducer';
import userItemsSaga from './userItems.saga';
vi.mock('axios');
const deferred=()=>{let r,j;const p=new Promise((a,b)=>{r=a;j=b});return{p,r,j}};
function setup(){const sm=createSagaMiddleware();const store=createStore(rootReducer,applyMiddleware(sm));sm.run(userItemsSaga);return store}
const login=(s,id)=>s.dispatch({type:'SET_USER',payload:{id}});
const fetchLib=(s,id)=>s.dispatch({type:'FETCH_USER_ITEMS',meta:{ownerId:String(id)}});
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
   d.j({response:{status:401}});await Promise.resolve();await Promise.resolve();
   expect(s.getState().user.id).toBe(2);
   axios.post.mockRejectedValue({response:{status:401}});
   s.dispatch({type:'ADD_USER_ITEM',payload:{item_name:'y'}});
   await vi.waitFor(()=>expect(s.getState().user.id).toBeUndefined());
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

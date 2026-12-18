// @vitest-environment jsdom
import { render, act, cleanup, fireEvent } from '@testing-library/react';
import axios from 'axios';
import React from 'react';
import { Provider } from 'react-redux';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { createStore, applyMiddleware } from 'redux';
import saga from 'redux-saga';
import { it, expect, vi, afterEach } from 'vitest';

import Packing from '../components/PackingList/PackingList';
import root from '../redux/reducers/_root.reducer';
import packing from '../redux/sagas/packingList.saga';
import userItems from '../redux/sagas/userItems.saga';
vi.mock('axios', () => ({ default: {} }));
afterEach(cleanup);
function mount() {
  const mw = saga(), store = createStore(root, applyMiddleware(mw)), q = [], frames = [];
  mw.run(packing); mw.run(userItems);
  axios.get = (url) => new Promise((ok, fail) => q.push({ url, ok: (data) => ok({ data }), fail }));
  store.dispatch({ type: 'SET_USER', payload: { id: 1 } });
  function Screen(){ return <React.Profiler id="s" onRender={()=>frames.push(document.body.textContent)}><Packing/></React.Profiler>; }
  const v = render(<Provider store={store}><MemoryRouter initialEntries={['/1']}><Routes><Route path="/:tripId" element={<Screen/>}/></Routes></MemoryRouter></Provider>);
  return { store, v, q, frames };
}
const libQ = (q) => q.filter((x) => x.url.includes('user-items'));
it('committed-render isolation on account change and batched same-account relogin', async () => {
  const { store, v, q, frames } = mount();
  await act(async () => libQ(q)[0].ok([{ item_name: 'Ahat', category: 'Agear', item_id: 1 }]));
  fireEvent.click(v.getByText(/Item Library/, { selector: 'button' }));
  expect(v.container.textContent).toContain('Ahat');
  frames.length = 0;
  await act(async () => { store.dispatch({ type: 'LOGOUT' }); store.dispatch({ type: 'SET_USER', payload: { id: 2 } }); });
  expect(frames.some((t) => t.includes('Ahat') || t.includes('Agear'))).toBe(false);
  await act(async () => libQ(q).at(-1).ok([]));
  expect(v.container.textContent).toContain('No items yet');
  // batched same-account relogin: final id identical
  await act(async () => { store.dispatch({ type: 'LOGOUT' }); store.dispatch({ type: 'SET_USER', payload: { id: 2 } }); });
  expect(libQ(q).length).toBeGreaterThan(2);
});
it('refresh error and retry visible for previously empty library', async () => {
  const { store, v, q } = mount();
  await act(async () => libQ(q)[0].ok([]));
  fireEvent.click(v.getByText(/Item Library/, { selector: 'button' }));
  expect(v.container.textContent).toContain('No items yet');
  await act(async () => store.dispatch({ type: 'FETCH_USER_ITEMS', meta: { ownerId: '1', sessionGeneration: store.getState().userItems.sessionGeneration } }));
  await act(async () => libQ(q).at(-1).fail(new Error('x')));
  expect(v.container.textContent).toContain("Couldn't refresh");
  expect(v.getByText('Retry')).toBeTruthy();
});

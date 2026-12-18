// @vitest-environment jsdom
import { render, act, cleanup, fireEvent } from '@testing-library/react';
import axios from 'axios';
import React from 'react';
import { Provider } from 'react-redux';
import { MemoryRouter, Routes, Route, useNavigate, useParams } from 'react-router-dom';
import { createStore, applyMiddleware } from 'redux';
import saga from 'redux-saga';
import { it, expect, vi, afterEach } from 'vitest';

import Checklist from '../components/Checklist/Checklist';
import Packing from '../components/PackingList/PackingList';
import root from '../redux/reducers/_root.reducer';
import checklist from '../redux/sagas/checklist.saga';
import packing from '../redux/sagas/packingList.saga';
vi.mock('axios', () => ({ default: {} }));
afterEach(cleanup);
function mount(Page) {
  const mw = saga(),
    store = createStore(root, applyMiddleware(mw)),
    q = [],
    frames = [];
  mw.run(packing);
  mw.run(checklist);
  axios.get = (url) => new Promise((ok, fail) => q.push({ url, ok: (data) => ok({ data }), fail }));
  store.dispatch({ type: 'SET_USER', payload: { id: 1 } });
  store.dispatch({ type: 'FETCH_USER_ITEMS_START', meta: { ownerId: '1' } });
  store.dispatch({
    type: 'SET_USER_ITEMS',
    payload: [{ item_name: 'hat', category: 'gear', item_id: 1 }],
    meta: { ownerId: '1', seq: store.getState().userItems.requestSeq, sessionGeneration: store.getState().userItems.sessionGeneration },
  });
  let go;
  function Screen() {
    go = useNavigate();
    const { tripId } = useParams();
    return (
      <React.Profiler id="screen" onRender={() => frames.push([tripId, document.body.textContent])}>
        <Page />
      </React.Profiler>
    );
  }
  const v = render(
    <Provider store={store}>
      <MemoryRouter initialEntries={['/1']}>
        <Routes>
          <Route path="/:tripId" element={<Screen />} />
        </Routes>
      </MemoryRouter>
    </Provider>
  );
  return { store, v, q, frames, nav: (id) => act(async () => go('/' + id)) };
}
for (const [Page, empty] of [
  [Packing, 'Nothing packed yet'],
  [Checklist, 'No tasks yet'],
]) {
  it('pending and failed are distinct from ' + empty, async () => {
    const { v, q } = mount(Page);
    expect.soft(v.container.textContent).not.toContain(empty);
    await act(async () => q[0].fail(new Error('failed')));
    expect.soft(v.container.textContent).not.toContain(empty);
  });
  it('actual A B A and account switch ' + empty, async () => {
    const { store, v, q, nav } = mount(Page);
    await nav(2);
    await nav(1);
    await act(async () => q[2].ok([{ item_name: 'new hat', packinglist_id: 3, checklist_id: 3 }]));
    await act(async () => {
      q[0].ok([]);
      q[1].fail();
    });
    expect(v.container.textContent).toContain('new hat');
    await act(async () => store.dispatch({ type: 'SET_USER', payload: { id: 2 } }));
    expect(v.container.textContent).not.toContain('new hat');
    expect(q).toHaveLength(4);
    await act(async () => q[3].ok([]));
    expect(v.container.textContent).toContain(empty);
  });
}
it('no A selection badge on B commit', async () => {
  const { v, q, frames, nav } = mount(Packing);
  await act(async () => q[0].ok([{ item_name: 'hat', packinglist_id: 1 }]));
  fireEvent.click(v.getByText(/Item Library/, { selector: 'button' }));
  expect(v.container.textContent).toContain('✓ Added');
  await nav(2);
  expect(frames.filter(([route, t]) => route === '2' && t.includes('✓ Added'))).toEqual([]);
});
for (const [Page, kind] of [
  [Packing, 'PACKING_LIST'],
  [Checklist, 'CHECKLIST'],
])
  for (const [verb, method] of [
    ['ADD', 'post'],
    ['UPDATE', 'put'],
    ['DELETE', 'delete'],
  ])
    for (const outcome of ['ok', 'fail'])
      for (const dest of ['trip', 'account', 'same']) {
        it([kind, verb, outcome, dest].join(' '), async () => {
          const { store, q, nav } = mount(Page);
          await act(async () => q[0].ok([]));
          let finish;
          axios[method] = vi.fn(
            () =>
              new Promise((res, rej) => {
                finish = () =>
                  outcome === 'ok' ? res({ data: { trip_id: 99 } }) : rej(Error('fail'));
              })
          );
          const item = { trip_id: 1, item_name: 'hat', packinglist_id: 4 };
          const payload =
            Page === Packing || verb === 'ADD'
              ? item
              : verb === 'UPDATE'
                ? { checklistId: 4, updatedItem: item }
                : 4;
          await act(async () =>
            store.dispatch({
              type: verb + '_' + kind + '_ITEM',
              payload,
              tripId: '1',
              trip_id: '1',
            })
          );
          if (dest === 'trip') await nav(2);
          if (dest === 'account')
            await act(async () => store.dispatch({ type: 'SET_USER', payload: { id: 2 } }));
          await act(async () => finish());
          expect(axios[method]).toHaveBeenCalledTimes(1);
          expect(q.length).toBe(2);
          expect(q[1].url.endsWith(dest === 'trip' ? '/2' : '/1')).toBe(true);
        });
      }
for (const [Page, empty] of [
  [Packing, 'Nothing packed yet'],
  [Checklist, 'No tasks yet'],
]) {
  it('retry settles ' + empty, async () => {
    const { v, q } = mount(Page);
    await act(async () => q[0].fail());
    fireEvent.click(v.getByText('Retry'));
    expect(q[1].url).toBe(q[0].url);
    expect(v.container.textContent).toContain('Loading');
    await act(async () => q[1].ok([]));
    expect(v.container.textContent).toContain(empty);
  });
  for (const phase of ['first', 'populated', 'error'])
    it('committed ' + phase + ' ' + empty, async () => {
      const { q, frames, nav } = mount(Page);
      if (phase !== 'first') {
        await act(async () =>
          phase === 'error'
            ? q[0].fail()
            : q[0].ok([{ item_name: 'hat', packinglist_id: 1, checklist_id: 1 }])
        );
        frames.length = 0;
        await nav(2);
      }
      expect(frames.filter(([, text]) => text.includes(empty) || text.includes('Retry'))).toEqual(
        []
      );
    });
}

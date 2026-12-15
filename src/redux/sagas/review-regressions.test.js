/* WP-03H.1 F17-F22 independent review regressions, integrated. */
import axios from "axios";
import { createStore, applyMiddleware } from "redux";
import saga from "redux-saga";
import { it, expect, vi } from "vitest";

import itinerary from "./itinerary.saga";
import links from "./itineraryMapItems.saga";
import location from "./location.saga";
import { getValidLocations } from "../../components/TripDetails/tripMapCoordinates";
import root from "../reducers/_root.reducer";

vi.mock("axios", () => ({ default: {} }));
const pin = (i) => ({ itinerary_id: i, latitude: i, longitude: 10 });
const flush = () => new Promise((r) => setTimeout(r, 0));
const F = "FETCH_ITINERARIES",
  J = F + "_WITH_MAP_ITEMS";
function setup() {
  const m = saga(),
    s = createStore(root, applyMiddleware(m)),
    q = [];
  for (let fn of [links, itinerary, location]) m.run(fn);
  axios.delete =
    axios.get =
    axios.post =
      vi.fn((url) => new Promise((ok, no) => q.push({ url, ok, no })));
  function send(type, payload, meta) {
    s.dispatch({ type, payload, meta });
    return q.at(-1);
  }
  async function finish(r, i) {
    r.ok({ data: { data: i ? [pin(i)] : [] } });
    await flush();
  }
  const state = s.getState,
    ids = () =>
      getValidLocations(state().location.locations).map((x) => x.itinerary_id);
  send("SET_USER", { id: 1 });
  return { send, state, ids, finish, q };
}
it("mismatch", async () => {
  const { state, send, ids, finish } = setup();
  await finish(send(F, 1), 5);
  send("PROFILE_SESSION_MISMATCH", undefined, { epoch: state().profile.epoch });
  send("SET_USER", { id: 2 });
  console.log("user", state().user.id, ids());
  expect(ids()).toEqual([]);
});
it("old location", async () => {
  const { state, send, ids, finish } = setup();
  await finish(send(F, 2), 9);
  send("FETCH_LOCATIONS", 1);
  console.log(state().location);
  expect(ids()).toEqual([9]);
});
it("joined failure", async () => {
  const { state, send, finish } = setup();
  await finish(send(F, 2), 9);
  send(J, 2).no(Error());
  await flush();
  expect(state().location.loading).toBe(false);
});
for (let late of [true, false])
  it("map items logout " + late, async () => {
    const { state, send } = setup();
    const r = send("FETCH_ITINERARY_MAP_ITEMS", 4);
    if (late) send("LOGOUT");
    r.ok({ data: [4] });
    await flush();
    if (!late) send("LOGOUT");
    console.log(
      state().itineraryMapItems,
      state().itineraries.itineraryMapItems,
    );
    expect(state().itineraryMapItems.items).toEqual([]);
  });
for (let op of ["ADD", "DELETE"])
  it(op + " refresh", async () => {
    const { send, q } = setup();
    send(F, 1);
    const r = send(op + "_ITINERARY_MAP_ITEM", {
      itinerary_id: 5,
      map_item_id: 8,
    });
    send("LOGOUT");
    send("SET_USER", { id: 2 });
    send(F, 2);
    r.ok({ data: {} });
    await flush();
    console.log(q.map((x) => x.url));
    expect(q.length).toBe(3);
  });
it("link after replacement", async () => {
  const { send, q } = setup();
  const r = send("ADD_ITINERARY", { tripId: 1, itinerary: { map_item_id: 8 } });
  send("SET_USER", { id: 2 });
  r.ok({ data: { id: 5 } });
  await flush();
  console.log(q.map((x) => x.url));
  expect(q.length).toBe(1);
});
it("deleted linked pin", async () => {
  const { send, q, ids, finish } = setup();
  await finish(send(J, 1), 5);
  await finish(send(F, 1));
  send("DELETE_ITINERARY", { itineraryId: 5, tripId: 1 }).ok({ data: {} });
  await flush();
  await finish(q.at(-1));
  console.log(
    ids(),
    q.map((r) => r.url),
  );
  expect(ids()).toEqual([]);
});

// @vitest-environment jsdom
import { render, fireEvent, act } from "@testing-library/react";
import React from "react";
import { Provider } from "react-redux";
import { createStore } from "redux";
import { it, expect, vi } from "vitest";

import TripMap from "./TripMap.jsx";
import root from "../../redux/reducers/_root.reducer";
vi.mock("react-map-gl", () => ({
  default: ({ children }) => children,
  Marker: ({ children }) => children,
  Popup: ({ children }) => children,
}));
it("removes popup across trips", () => {
  const store = createStore(root),
    send = (type, payload) =>
      store.dispatch({
        type,
        payload,
        meta: {
          tripId: String(
            type === "SET_ITINERARIES"
              ? (payload.data[0]?.itinerary_id ?? 2)
              : payload,
          ),
          sessionGeneration: 0,
        },
      });
  send("SET_USER", { id: 8 });
  const a = {
    itinerary_id: 1,
    latitude: 12,
    longitude: 13,
    notes: "only on A",
  };
  send("FETCH_ITINERARIES", 1);
  send("SET_ITINERARIES", { data: [a] });
  send("FETCH_LOCATIONS", 1);
  send("SET_LOCATIONS", { tripId: 1, sessionGeneration: 0, locations: [a] });
  const map = (id) => (
    <Provider store={store}>
      <TripMap tripId={id} />
    </Provider>
  );
  const v = render(map(1));
  fireEvent.click(v.getByRole("img"));
  expect(v.container.textContent).toContain("only on A");
  act(() => {
    send("FETCH_ITINERARIES", 2);
    send("SET_ITINERARIES", { data: [] });
    send("FETCH_LOCATIONS", 2);
    send("SET_LOCATIONS", { tripId: 2, sessionGeneration: 0, locations: [] });
  });
  v.rerender(map(2));
  expect(v.queryByRole("img")).toBeNull();
  console.log(v.container.textContent);
  expect(v.container.textContent).not.toContain("only on A");
  act(() => {
    send("FETCH_ITINERARIES", 1);
    send("FETCH_ITINERARIES_WITH_MAP_ITEMS", 1);
  });
  v.rerender(map(1));
  console.log("back", v.container.textContent);
  expect(v.container.textContent).not.toContain("only on A");
});

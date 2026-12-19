// @vitest-environment jsdom
import { render } from '@testing-library/react';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';

let props;
vi.mock('react-map-gl', () => ({ default: (p) => { props = p; return <div>{p.children}</div>; }, Marker: ({children}) => <div>{children}</div> }));
import AppMap from './Map';
describe('WW-MAP-02A AppMap camera', () => {
  it('uncontrolled by default: initialViewState, no viewState/onMoveEnd', () => {
    render(<AppMap mapboxAccessToken="x" />);
    expect(props.initialViewState).toBeTruthy(); expect(props.viewState).toBeUndefined(); expect(props.onMoveEnd).toBeUndefined();
  });
  it('controlled compatibility preserved', () => {
    const vs = { latitude: 1, longitude: 2, zoom: 3 }; const fn = vi.fn();
    render(<AppMap mapboxAccessToken="x" viewState={vs} onMoveEnd={fn} />);
    expect(props.viewState).toBe(vs); props.onMoveEnd({}); expect(fn).toHaveBeenCalled();
  });
});

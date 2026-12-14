import { describe, expect, it } from 'vitest';

import { getTripMapBounds, getValidLocations, parseCoordinate } from './tripMapCoordinates';

describe('parseCoordinate', () => {
  it('parses numeric strings from Postgres', () => {
    expect(parseCoordinate('46.877200', -90, 90)).toBe(46.8772);
    expect(parseCoordinate('-96.7898', -180, 180)).toBe(-96.7898);
    expect(parseCoordinate(0, -90, 90)).toBe(0);
  });

  it('rejects missing and non-numeric values instead of coercing them', () => {
    // Number(null) and Number('') are both 0, which would put a pin in the
    // Gulf of Guinea rather than dropping it.
    expect(parseCoordinate(null, -90, 90)).toBeNaN();
    expect(parseCoordinate(undefined, -90, 90)).toBeNaN();
    expect(parseCoordinate('', -90, 90)).toBeNaN();
    expect(parseCoordinate('not-a-coordinate', -90, 90)).toBeNaN();
    expect(parseCoordinate(Infinity, -90, 90)).toBeNaN();
  });

  it('rejects out-of-range values', () => {
    expect(parseCoordinate(91, -90, 90)).toBeNaN();
    expect(parseCoordinate(-181, -180, 180)).toBeNaN();
  });
});

describe('getValidLocations', () => {
  it('keeps only locations with a valid latitude and longitude', () => {
    const locations = [
      { itinerary_id: 1, latitude: '46.8772', longitude: '-96.7898' },
      { itinerary_id: 2, latitude: null, longitude: null },
      { itinerary_id: 3, latitude: 'abc', longitude: 'def' },
      { itinerary_id: 4, latitude: 40, longitude: null },
      null,
    ];

    expect(getValidLocations(locations)).toEqual([
      { itinerary_id: 1, latitude: 46.8772, longitude: -96.7898 },
    ]);
    expect(getValidLocations(undefined)).toEqual([]);
  });
});

describe('getTripMapBounds', () => {
  it('returns null when there is nothing valid to frame', () => {
    expect(getTripMapBounds([])).toBeNull();
  });

  it('frames multiple locations', () => {
    const result = getTripMapBounds([
      { latitude: 40, longitude: -98 },
      { latitude: 42, longitude: -94 },
    ]);

    expect(result.bounds).toEqual([
      [-98, 40],
      [-94, 42],
    ]);
    expect(result.center).toEqual({ latitude: 41, longitude: -96 });
    expect(result.isSinglePoint).toBe(false);
  });

  it('widens bounds for pins sharing a longitude', () => {
    const result = getTripMapBounds([
      { latitude: 40, longitude: -96 },
      { latitude: 42, longitude: -96 },
    ]);

    const [[west], [east]] = result.bounds;
    expect(east - west).toBeGreaterThan(0);
    expect(result.center.longitude).toBe(-96);
  });

  it('widens bounds for pins sharing a latitude', () => {
    const result = getTripMapBounds([
      { latitude: 40, longitude: -98 },
      { latitude: 40, longitude: -94 },
    ]);

    const [[, south], [, north]] = result.bounds;
    expect(north - south).toBeGreaterThan(0);
    expect(result.center.latitude).toBe(40);
  });

  it('marks a single location so the map can center instead of fitting', () => {
    const result = getTripMapBounds([{ latitude: 46.8772, longitude: -96.7898 }]);

    expect(result.isSinglePoint).toBe(true);
    expect(result.center).toEqual({ latitude: 46.8772, longitude: -96.7898 });
    expect(result.bounds.flat().every(Number.isFinite)).toBe(true);
  });
});

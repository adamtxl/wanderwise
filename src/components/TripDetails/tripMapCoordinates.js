// Coordinates arrive from Postgres numeric columns as strings, and older
// rows can hold nulls or values that were never validated. Mapbox throws
// "Invalid LngLat object: (NaN, NaN)" when it is handed a non-finite
// coordinate or a zero-area bounds, and that error takes the page down
// with it, so everything the trip map renders goes through here first.

const MIN_BOUNDS_SPAN = 0.02;

export const parseCoordinate = (value, min, max) => {
  if (value === null || value === undefined || value === '') return NaN;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) return NaN;
  return parsed;
};

export const getValidLocations = (locations) => {
  if (!Array.isArray(locations)) return [];
  return locations
    .map((location) => ({
      ...location,
      latitude: parseCoordinate(location?.latitude, -90, 90),
      longitude: parseCoordinate(location?.longitude, -180, 180),
    }))
    .filter(
      (location) => Number.isFinite(location.latitude) && Number.isFinite(location.longitude)
    );
};

const expandSpan = (min, max, limit) => {
  if (max - min >= MIN_BOUNDS_SPAN) return [min, max];
  const padding = (MIN_BOUNDS_SPAN - (max - min)) / 2;
  return [Math.max(-limit, min - padding), Math.min(limit, max + padding)];
};

// Returns null when there is nothing valid to frame. Bounds are widened to
// a minimum span so pins sharing a latitude or longitude do not produce a
// zero-area bounds for fitBounds.
export const getTripMapBounds = (validLocations) => {
  if (!validLocations.length) return null;

  const latitudes = validLocations.map((location) => location.latitude);
  const longitudes = validLocations.map((location) => location.longitude);
  const minLat = Math.min(...latitudes);
  const maxLat = Math.max(...latitudes);
  const minLng = Math.min(...longitudes);
  const maxLng = Math.max(...longitudes);

  const [west, east] = expandSpan(minLng, maxLng, 180);
  const [south, north] = expandSpan(minLat, maxLat, 90);

  return {
    bounds: [
      [west, south],
      [east, north],
    ],
    center: {
      latitude: (minLat + maxLat) / 2,
      longitude: (minLng + maxLng) / 2,
    },
    isSinglePoint: minLat === maxLat && minLng === maxLng,
  };
};

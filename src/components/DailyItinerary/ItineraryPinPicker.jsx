import React, { useEffect } from 'react';
import Map, { Marker } from 'react-map-gl';
import { useDispatch, useSelector } from 'react-redux';
import 'mapbox-gl/dist/mapbox-gl.css';

const MAPBOX_TOKEN = import.meta.env.VITE_MAPBOX_TOKEN;
const savedPinIcon = '/images/Globe_4.png';

// The create form used to fall back to the center of the US when no pin was
// picked, so a pin sitting exactly here was almost certainly never placed.
const PLACEHOLDER = { latitude: 39.5, longitude: -98.35 };

const toCoord = (v) => (v === null || v === undefined || v === '' ? NaN : Number(v));

export const isPlaceholderPin = (lat, lng) =>
  Math.abs(lat - PLACEHOLDER.latitude) < 1e-6 && Math.abs(lng - PLACEHOLDER.longitude) < 1e-6;

/**
 * Map for moving an itinerary's pin. Click anywhere to drop it, drag it to
 * fine-tune, or click a saved map pin to snap to it and take its name.
 * Calls onChange({ latitude, longitude, location? }).
 */
const ItineraryPinPicker = ({ latitude, longitude, onChange }) => {
  const dispatch = useDispatch();
  const savedPins = useSelector((state) => state.mapItems.items) || [];

  useEffect(() => {
    dispatch({ type: 'FETCH_MAP_ITEMS' });
  }, [dispatch]);

  const lat = toCoord(latitude);
  const lng = toCoord(longitude);
  const hasPin = Number.isFinite(lat) && Number.isFinite(lng);
  const placeholder = hasPin && isPlaceholderPin(lat, lng);

  if (!MAPBOX_TOKEN) {
    return <div className="di-pin-hint">Map unavailable: VITE_MAPBOX_TOKEN is not set.</div>;
  }

  const setPin = (newLat, newLng, extra = {}) =>
    onChange({
      latitude: Number(newLat.toFixed(6)),
      longitude: Number(newLng.toFixed(6)),
      ...extra,
    });

  return (
    <div className="di-pin-picker">
      <div className="di-pin-hint">
        {!hasPin
          ? 'No pin yet. Click the map to place one.'
          : placeholder
            ? 'This pin is at the default placeholder spot. Click the map to move it.'
            : 'Click the map or drag the pin to move it. Globe icons are your saved pins.'}
      </div>
      <div className="di-pin-map">
        <Map
          mapboxAccessToken={MAPBOX_TOKEN}
          mapStyle="mapbox://styles/mapbox/streets-v11"
          style={{ width: '100%', height: '100%' }}
          initialViewState={
            hasPin && !placeholder
              ? { latitude: lat, longitude: lng, zoom: 12 }
              : { latitude: PLACEHOLDER.latitude, longitude: PLACEHOLDER.longitude, zoom: 3 }
          }
          dragRotate={false}
          cursor="crosshair"
          onClick={(e) => setPin(e.lngLat.lat, e.lngLat.lng)}
        >
          {savedPins.map((p) => {
            const pLat = toCoord(p.latitude);
            const pLng = toCoord(p.longitude);
            if (!Number.isFinite(pLat) || !Number.isFinite(pLng)) return null;
            return (
              <Marker
                key={p.id}
                latitude={pLat}
                longitude={pLng}
                anchor="bottom"
                onClick={(e) => {
                  // Keep the click from also reaching the map and dropping a pin
                  e.originalEvent.stopPropagation();
                  setPin(pLat, pLng, p.title ? { location: p.title } : {});
                }}
              >
                <img
                  src={savedPinIcon}
                  alt={p.title || 'Saved pin'}
                  title={p.title}
                  className="di-pin-saved"
                />
              </Marker>
            );
          })}

          {hasPin && (
            <Marker
              latitude={lat}
              longitude={lng}
              anchor="bottom"
              draggable
              onDragEnd={(e) => setPin(e.lngLat.lat, e.lngLat.lng)}
              color="#c9a84c"
            />
          )}
        </Map>
      </div>
      {hasPin && (
        <div className="di-pin-coords">
          {lat.toFixed(5)}, {lng.toFixed(5)}
        </div>
      )}
    </div>
  );
};

export default ItineraryPinPicker;

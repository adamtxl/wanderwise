// TripMap.jsx
import React, { useEffect, useMemo, useRef, useState } from 'react';
import Map, { Marker, Popup } from 'react-map-gl';
import { useDispatch, useSelector } from 'react-redux';
import 'mapbox-gl/dist/mapbox-gl.css';
import { Card } from 'react-bootstrap';

import { getTripMapBounds, getValidLocations, parseCoordinate } from './tripMapCoordinates';

// If the file lives in /public/images/Eye_4.png, reference it as an absolute path:
const eyeMarkerIcon = '/images/Eye_4.png';

const MAPBOX_TOKEN = import.meta.env.VITE_MAPBOX_TOKEN; // Vite-style env var

const TripMap = ({ tripId, getCursor: getCursorProp, onMarkerClick }) => {
  const dispatch = useDispatch();
  const locationState = useSelector((state) => state.location);
  const userId = useSelector((state) => state.user?.id);
  // F11: never render another trip's pins.
  const locations =
    String(locationState?.tripId) === String(tripId)
      ? locationState.locations || []
      : [];
  const itineraries = useSelector((state) => state.itineraries.itineraries) || [];

  const initialViewState = { latitude: 46.8772, longitude: -96.7898, zoom: 10 };

  const [selection, setSelection] = useState(null);
  const selectionKey = `${tripId}|${userId ?? ''}`;
  if (selection && selection.key !== selectionKey) setSelection(null);
  const selectedItinerary =
    selection?.key === selectionKey ? selection.itinerary : null;
  const setSelectedItinerary = (itinerary) =>
    setSelection(itinerary ? { key: selectionKey, itinerary } : null);
  const [mapLoaded, setMapLoaded] = useState(false);
  const mapRef = useRef(null);

  // Only finite, in-range coordinates may reach Mapbox. Anything else
  // makes fitBounds throw "Invalid LngLat object: (NaN, NaN)".
  const validLocations = useMemo(() => getValidLocations(locations), [locations]);
  const tripMapBounds = useMemo(() => getTripMapBounds(validLocations), [validLocations]);

  const cursorFn =
    getCursorProp ??
    ((state) => {
      if (state?.isDragging) return 'grabbing';
      if (state?.isHovering) return 'pointer';
      return 'grab';
    });

  // If itineraries load, fetch locations for this trip
  useEffect(() => {
    if (tripId) {
      dispatch({ type: 'FETCH_LOCATIONS', payload: tripId });
    }
  }, [itineraries, tripId, dispatch]);

  const framedKeyRef = useRef(null);

  useEffect(() => {
    if (!mapLoaded || !mapRef.current || !tripMapBounds) return;
    const { bounds, center, isSinglePoint } = tripMapBounds;
    const framingKey = `${tripId}|${bounds.toString()}`;
    if (framedKeyRef.current === framingKey) return;
    const container = mapRef.current.getContainer?.();
    const width = container?.clientWidth;
    const height = container?.clientHeight;
    if ((width !== undefined && width <= 0) || (height !== undefined && height <= 0)) return;
    try {
      if (isSinglePoint) {
        mapRef.current.easeTo({ center: [center.longitude, center.latitude], zoom: 14, duration: 50 });
      } else {
        const padding = width && height ? Math.max(0, Math.min(60, Math.floor(Math.min(width, height) / 4))) : 60;
        mapRef.current.fitBounds(bounds, { padding, duration: 50 });
      }
      framedKeyRef.current = framingKey;
    } catch (error) {
      console.error('Could not frame trip map to its locations', error);
    }
  }, [tripMapBounds, mapLoaded, tripId]);

  const handleMarkerClick = (location) => {
    let matched = itineraries.find(
      (itinerary) => String(itinerary.itinerary_id) === String(location.itinerary_id)
    );

    if (!matched) {
      matched = itineraries.find(
        (itinerary) =>
          Number(itinerary.latitude) === Number(location.latitude) &&
          Number(itinerary.longitude) === Number(location.longitude)
      );
    }

    if (matched) {
      setSelectedItinerary({
        ...matched,
        latitude: location.latitude,
        longitude: location.longitude,
      });
    } else {
      setSelectedItinerary({
        latitude: location.latitude,
        longitude: location.longitude,
        location: 'No details available',
        activity: 'Activity not found',
        notes: 'No additional notes',
      });
    }
  };

  const handleCloseCard = () => setSelectedItinerary(null);

  const selectedLatitude = parseCoordinate(selectedItinerary?.latitude, -90, 90);
  const selectedLongitude = parseCoordinate(selectedItinerary?.longitude, -180, 180);
  const hasSelectedLocation =
    Number.isFinite(selectedLatitude) && Number.isFinite(selectedLongitude);

  return (
    <Map
      ref={mapRef}
      mapboxAccessToken={MAPBOX_TOKEN}
      mapStyle="mapbox://styles/mapbox/streets-v11"
      style={{ width: '100%', height: 800 }}
      initialViewState={initialViewState}
      onLoad={() => setMapLoaded(true)}
      getCursor={cursorFn}
      touchAction="pan-y" // or "none" if you prefer to disable page scroll on touch
      dragPan={true}
      dragRotate={false}
      onResize={() => {}}
    >
      {validLocations.map((location, idx) => {
        return (
          <Marker
            key={`${location.itinerary_id ?? 'x'}-${location.latitude}-${location.longitude}-${idx}`}
            latitude={location.latitude}
            longitude={location.longitude}
            anchor="bottom"
          >
            <img
              src={eyeMarkerIcon}
              alt="Selection marker"
              style={{ width: 25, height: 25, cursor: 'pointer' }}
              onClick={() => {
                onMarkerClick?.(location);
                handleMarkerClick(location);
              }}
            />
          </Marker>
        );
      })}

      {selectedItinerary && hasSelectedLocation && (
        <Popup
          longitude={selectedLongitude}
          latitude={selectedLatitude}
          closeButton
          closeOnClick={false}
          onClose={handleCloseCard}
          anchor="top"
        >
          <Card style={{ width: 200, padding: 10 }}>
            <Card.Title>{selectedItinerary.location || 'Location Details'}</Card.Title>
            <Card.Text>
              <strong>Activity:</strong> {selectedItinerary.activity || 'No activity available'}
            </Card.Text>
            <Card.Text>
              <strong>Notes:</strong> {selectedItinerary.notes || 'No notes available'}
            </Card.Text>
          </Card>
        </Popup>
      )}
    </Map>
  );
};

export default TripMap;

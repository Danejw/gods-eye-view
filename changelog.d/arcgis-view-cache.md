- Reuse buffered ArcGIS view data and recent geographic windows, respecting
  dataset cache lifetimes and exact-view fallback for capped results. Retain
  ground draw sets across camera moves and retry failed loads with bounded
  backoff instead of discarding the last good geometry.

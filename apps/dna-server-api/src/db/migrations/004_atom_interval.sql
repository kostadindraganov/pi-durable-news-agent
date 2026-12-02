UPDATE sources SET interval_min = 360 WHERE kind = 'atom' AND interval_min <> 360;

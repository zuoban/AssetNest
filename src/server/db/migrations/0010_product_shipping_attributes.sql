ALTER TABLE products ADD COLUMN weight_g REAL
  CHECK (weight_g > 0 AND weight_g <= 1.7976931348623157e308);
ALTER TABLE products ADD COLUMN package_length_cm REAL
  CHECK (package_length_cm > 0 AND package_length_cm <= 1.7976931348623157e308);
ALTER TABLE products ADD COLUMN package_width_cm REAL
  CHECK (package_width_cm > 0 AND package_width_cm <= 1.7976931348623157e308);
ALTER TABLE products ADD COLUMN package_height_cm REAL
  CHECK (package_height_cm > 0 AND package_height_cm <= 1.7976931348623157e308);

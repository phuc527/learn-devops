-- Dữ liệu mẫu: 3 trạm, 20 món, 10 bàn. Chỉ chạy khi volume dữ liệu còn trống.

INSERT INTO stations (code, name) VALUES
  ('hot',  'Bếp nóng'),
  ('cold', 'Bếp lạnh'),
  ('bar',  'Quầy bar');

INSERT INTO menu_items (station_id, name, price)
SELECT s.id, m.name, m.price
FROM (VALUES
  ('hot',  'Phở bò tái',           55000),
  ('hot',  'Phở gà',               50000),
  ('hot',  'Bún bò Huế',           60000),
  ('hot',  'Cơm tấm sườn bì chả',  65000),
  ('hot',  'Mì xào hải sản',       70000),
  ('hot',  'Cơm chiên dương châu', 55000),
  ('hot',  'Lẩu thái (2 người)',  250000),
  ('hot',  'Nem rán',              45000),
  ('cold', 'Gỏi cuốn tôm thịt',    40000),
  ('cold', 'Gỏi ngó sen',          65000),
  ('cold', 'Nộm bò khô',           50000),
  ('cold', 'Salad dầu giấm',       45000),
  ('cold', 'Chè khúc bạch',        30000),
  ('bar',  'Trà đá',                5000),
  ('bar',  'Trà chanh',            20000),
  ('bar',  'Cà phê sữa đá',        29000),
  ('bar',  'Nước cam ép',          35000),
  ('bar',  'Sinh tố bơ',           40000),
  ('bar',  'Bia Saigon',           22000),
  ('bar',  'Coca-Cola',            15000)
) AS m(station, name, price)
JOIN stations s ON s.code = m.station;

INSERT INTO tables (code, seats)
SELECT 'B' || lpad(n::text, 2, '0'), CASE WHEN n <= 6 THEN 4 ELSE 6 END
FROM generate_series(1, 10) AS n;

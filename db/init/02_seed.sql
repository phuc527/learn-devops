-- Dữ liệu mẫu: 3 trạm, 20 món, 10 bàn. Chỉ chạy khi volume dữ liệu còn trống.

INSERT INTO stations (code, name) VALUES
  ('hot',  'Bếp nóng'),
  ('cold', 'Bếp lạnh'),
  ('bar',  'Quầy bar');

-- ORDER BY m.ord: JOIN không giữ thứ tự dòng → không có nó, id món bị xáo (Phở bò tái ≠ 1)
INSERT INTO menu_items (station_id, name, price)
SELECT s.id, m.name, m.price
FROM (VALUES
  ( 1, 'hot',  'Phở bò tái',           55000),
  ( 2, 'hot',  'Phở gà',               50000),
  ( 3, 'hot',  'Bún bò Huế',           60000),
  ( 4, 'hot',  'Cơm tấm sườn bì chả',  65000),
  ( 5, 'hot',  'Mì xào hải sản',       70000),
  ( 6, 'hot',  'Cơm chiên dương châu', 55000),
  ( 7, 'hot',  'Lẩu thái (2 người)',  250000),
  ( 8, 'hot',  'Nem rán',              45000),
  ( 9, 'cold', 'Gỏi cuốn tôm thịt',    40000),
  (10, 'cold', 'Gỏi ngó sen',          65000),
  (11, 'cold', 'Nộm bò khô',           50000),
  (12, 'cold', 'Salad dầu giấm',       45000),
  (13, 'cold', 'Chè khúc bạch',        30000),
  (14, 'bar',  'Trà đá',                5000),
  (15, 'bar',  'Trà chanh',            20000),
  (16, 'bar',  'Cà phê sữa đá',        29000),
  (17, 'bar',  'Nước cam ép',          35000),
  (18, 'bar',  'Sinh tố bơ',           40000),
  (19, 'bar',  'Bia Saigon',           22000),
  (20, 'bar',  'Coca-Cola',            15000)
) AS m(ord, station, name, price)
JOIN stations s ON s.code = m.station
ORDER BY m.ord;

INSERT INTO tables (code, seats)
SELECT 'B' || lpad(n::text, 2, '0'), CASE WHEN n <= 6 THEN 4 ELSE 6 END
FROM generate_series(1, 10) AS n;

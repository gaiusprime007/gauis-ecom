-- Sample data for local testing. Safe-ish to run once.
-- Run: npm run seed:sample   (or psql ... -f db/sample-data.sql)

BEGIN;

-- Categories
INSERT INTO categories (id, name, description)
SELECT gen_random_uuid(), c.name, c.descr
FROM (VALUES
  ('Vegetables','Fresh farm vegetables'),
  ('Fruits','Seasonal fruits'),
  ('Tubers','Yam, cassava & more'),
  ('Grains','Maize, rice & cereals')
) AS c(name, descr)
WHERE NOT EXISTS (SELECT 1 FROM categories WHERE categories.name = c.name);

-- A farm (seller) and a customer
INSERT INTO users (id, phone_number, role, status, is_verified, first_name, last_name, full_name, farm_name, email)
VALUES
  (gen_random_uuid(), '+233241110001', 'farm', 'active', TRUE, 'Kwame', 'Mensah', 'Kwame Mensah', 'Green Valley Farms', 'greenvalley@farms.gh')
ON CONFLICT (phone_number) DO NOTHING;

INSERT INTO users (id, phone_number, role, status, is_verified, first_name, last_name, full_name, email)
VALUES
  (gen_random_uuid(), '+233241110002', 'customer', 'active', TRUE, 'Ama', 'Owusu', 'Ama Owusu', 'ama@example.com')
ON CONFLICT (phone_number) DO NOTHING;

-- Products for the farm, with inventory
WITH farm AS (SELECT id FROM users WHERE phone_number='+233241110001'),
     veg  AS (SELECT id FROM categories WHERE name='Vegetables'),
     fru  AS (SELECT id FROM categories WHERE name='Fruits'),
     tub  AS (SELECT id FROM categories WHERE name='Tubers')
INSERT INTO products (id, category_id, seller_id, name, description, price, unit, is_active)
SELECT gen_random_uuid(), cat, (SELECT id FROM farm), p.name, p.descr, p.price, p.unit, TRUE
FROM (VALUES
  ('Tomatoes',   'Fresh red tomatoes',      12.50, 'kg', (SELECT id FROM veg)),
  ('Garden Eggs','Local garden eggs',        8.00, 'kg', (SELECT id FROM veg)),
  ('Pepper',     'Hot fresh pepper',         15.00, 'kg', (SELECT id FROM veg)),
  ('Pineapple',  'Sweet ripe pineapple',     10.00, 'each',(SELECT id FROM fru)),
  ('Banana',     'Ripe bananas',              6.00, 'bunch',(SELECT id FROM fru)),
  ('Yam',        'Fresh puna yam',           25.00, 'tuber',(SELECT id FROM tub))
) AS p(name, descr, price, unit, cat)
WHERE NOT EXISTS (SELECT 1 FROM products WHERE products.name = p.name);

-- Inventory for any product missing a stock row
INSERT INTO product_inventory (id, product_id, quantity)
SELECT gen_random_uuid(), p.id, 50
FROM products p
WHERE NOT EXISTS (SELECT 1 FROM product_inventory inv WHERE inv.product_id = p.id);

-- Payout method for the farm
WITH farm AS (SELECT id FROM users WHERE phone_number='+233241110001')
INSERT INTO payout_methods (id, user_id, type, provider, account_number, account_name, is_default)
SELECT gen_random_uuid(), (SELECT id FROM farm), 'mobile_money', 'MTN MoMo', '0241110001', 'Green Valley Farms', TRUE
WHERE NOT EXISTS (SELECT 1 FROM payout_methods pm WHERE pm.user_id = (SELECT id FROM farm));

-- A couple of successful payments (so the dashboard shows revenue)
WITH cust AS (SELECT id FROM users WHERE phone_number='+233241110002')
INSERT INTO payments (id, reference, user_id, amount, fee, status, method)
SELECT gen_random_uuid(), r.ref, (SELECT id FROM cust), r.amount, round(r.amount*0.02,2), 'success', 'card'
FROM (VALUES ('GS-SAMPLE-1', 120.00), ('GS-SAMPLE-2', 76.50), ('GS-SAMPLE-3', 220.00)) AS r(ref, amount)
WHERE NOT EXISTS (SELECT 1 FROM payments WHERE payments.reference = r.ref);

COMMIT;

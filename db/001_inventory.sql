BEGIN;
CREATE TABLE IF NOT EXISTS customers(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,email text NOT NULL UNIQUE,created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS orders(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,customer_id bigint NOT NULL REFERENCES customers(id),status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','paid','cancelled','expired')),amount_usd_cents integer NOT NULL CHECK(amount_usd_cents>=10000 AND amount_usd_cents%10000=0),expires_at timestamptz NOT NULL,created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS inventory(x integer NOT NULL CHECK(x BETWEEN 0 AND 99),y integer NOT NULL CHECK(y BETWEEN 0 AND 99),order_id bigint REFERENCES orders(id),PRIMARY KEY(x,y));
INSERT INTO inventory(x,y) SELECT x,y FROM generate_series(0,99) x CROSS JOIN generate_series(0,99) y ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS advertisements(order_id bigint PRIMARY KEY REFERENCES orders(id),target_url text NOT NULL,image_key text NOT NULL,status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')));
CREATE TABLE IF NOT EXISTS payments(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,order_id bigint NOT NULL REFERENCES orders(id),reference text NOT NULL UNIQUE,amount_minor bigint NOT NULL CHECK(amount_minor>0),currency char(3) NOT NULL,confirmed_at timestamptz NOT NULL DEFAULT now());
COMMIT;
-- Reservation implementation must lock requested inventory rows in deterministic order,
-- verify availability and calculate price server-side within one transaction.
-- Expiration and payment confirmation must lock the order before changing its state.

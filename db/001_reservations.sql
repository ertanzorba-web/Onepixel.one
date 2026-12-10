-- Apply to PostgreSQL before enabling sales.
CREATE TABLE orders (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 brand text NOT NULL CHECK (length(brand) BETWEEN 1 AND 100),
 email text NOT NULL CHECK (length(email) BETWEEN 3 AND 254),
 website text NOT NULL CHECK (website ~ '^https?://'),
 x integer NOT NULL, y integer NOT NULL, w integer NOT NULL, h integer NOT NULL,
 amount_usd integer GENERATED ALWAYS AS (w*h*100) STORED,
 status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','published','cancelled','expired')),
 expires_at timestamptz NOT NULL DEFAULT now()+interval '24 hours',
 created_at timestamptz NOT NULL DEFAULT now(),
 CHECK (x>=0 AND y>=0 AND w>0 AND h>0 AND x+w<=100 AND y+h<=100)
);
CREATE TABLE occupied_cells (
 cell integer PRIMARY KEY CHECK(cell BETWEEN 0 AND 9999),
 order_id uuid REFERENCES orders(id) ON DELETE RESTRICT
);
INSERT INTO occupied_cells(cell) VALUES (0),(6),(99),(776),(2025),(8887);
CREATE FUNCTION reserve_space(p_brand text,p_email text,p_website text,p_x integer,p_y integer,p_w integer,p_h integer)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE oid uuid;
BEGIN
 INSERT INTO orders(brand,email,website,x,y,w,h) VALUES(p_brand,p_email,p_website,p_x,p_y,p_w,p_h) RETURNING id INTO oid;
 INSERT INTO occupied_cells(cell,order_id)
 SELECT yy*100+xx,oid FROM generate_series(p_y,p_y+p_h-1) yy CROSS JOIN generate_series(p_x,p_x+p_w-1) xx ORDER BY yy,xx;
 RETURN oid;
END;
$$;
-- A conflicting cell aborts the entire reservation transaction.
-- Expiration and payment transitions must lock the order row before changing status or releasing cells.

-- A short code the customer reads aloud at pickup ("KMX-472"), so the rider
-- can confirm they are collecting the right order.
ALTER TABLE "Order" ADD COLUMN "code" VARCHAR(8);

-- Give existing orders a code too, so trips in progress at deploy time have
-- one. Same alphabet as the app: no I, L, O, 0 or 1.
DO $$
DECLARE
  letters CONSTANT TEXT := 'ABCDEFGHJKMNPQRSTUVWXYZ';
  digits  CONSTANT TEXT := '23456789';
  rec RECORD;
  candidate TEXT;
BEGIN
  FOR rec IN SELECT "id" FROM "Order" WHERE "code" IS NULL LOOP
    LOOP
      candidate :=
        substr(letters, 1 + floor(random() * 23)::int, 1) ||
        substr(letters, 1 + floor(random() * 23)::int, 1) ||
        substr(letters, 1 + floor(random() * 23)::int, 1) || '-' ||
        substr(digits, 1 + floor(random() * 8)::int, 1) ||
        substr(digits, 1 + floor(random() * 8)::int, 1) ||
        substr(digits, 1 + floor(random() * 8)::int, 1);
      EXIT WHEN NOT EXISTS (SELECT 1 FROM "Order" WHERE "code" = candidate);
    END LOOP;
    UPDATE "Order" SET "code" = candidate WHERE "id" = rec."id";
  END LOOP;
END $$;

CREATE UNIQUE INDEX "Order_code_key" ON "Order"("code");

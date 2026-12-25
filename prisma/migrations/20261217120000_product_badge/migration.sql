-- Optional merchandising label shown on product cards ("Bestseller", "Festive special", ...).
ALTER TABLE "products" ADD COLUMN "badge" VARCHAR(40);

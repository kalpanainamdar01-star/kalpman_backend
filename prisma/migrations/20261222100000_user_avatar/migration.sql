-- Customer profile photo, stored on Cloudinary (kalpaman/avatars).
ALTER TABLE "users" ADD COLUMN "avatar_url" VARCHAR(500);
ALTER TABLE "users" ADD COLUMN "avatar_public_id" VARCHAR(255);

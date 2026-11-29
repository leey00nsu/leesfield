ALTER TABLE "ImageGeneration" ADD COLUMN "outputProjectIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "VideoGeneration" ADD COLUMN "outputProjectIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "AudioGeneration" ADD COLUMN "outputProjectIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "MediaUploadSession" ADD COLUMN "outputProjectIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

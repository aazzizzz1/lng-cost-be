ALTER TABLE "UkcAssessment" DROP CONSTRAINT "UkcAssessment_userId_fkey";
ALTER TABLE "UkcAssessment" ALTER COLUMN "userId" DROP NOT NULL;
ALTER TABLE "UkcAssessment" ADD CONSTRAINT "UkcAssessment_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE dealers ADD COLUMN promotion_revenue_enabled integer NOT NULL DEFAULT 0 CHECK (promotion_revenue_enabled IN (0, 1));
--> statement-breakpoint
ALTER TABLE merchants ADD COLUMN promotion_revenue integer CHECK (promotion_revenue IS NULL OR (typeof(promotion_revenue) = 'integer' AND promotion_revenue BETWEEN 0 AND 9007199254740991));

-- Synthetic data for the OpenShop demo, loaded there in place of seed.sql.
-- The products and prices match that demo's storefront. No connected sender or scheduled deliveries.
INSERT INTO audiences (id, name, description) VALUES
  ('audience-customers', 'Customers', 'Sample shoppers who asked for news from Northlight Supply.');
INSERT INTO settings (id, publication_name, from_name, default_audience_id, footer_text) VALUES
  (1, 'Northlight Supply News', 'Northlight Supply', 'audience-customers', 'A sample publication. All people and addresses in this demo are fictional.');
INSERT INTO contacts (id, audience_id, email, first_name, last_name, status, consent_source, consent_evidence) VALUES
  ('reader-maya', 'audience-customers', 'maya.lin@example.com', 'Maya', 'Lin', 'subscribed', 'manual', 'Fictional opt-in used only to demonstrate audience management.'),
  ('reader-claire', 'audience-customers', 'claire.bennett@example.com', 'Claire', 'Bennett', 'pending', 'manual', ''),
  ('reader-noor', 'audience-customers', 'noor.bakker@example.com', 'Noor', 'Bakker', 'unsubscribed', 'manual', 'Fictional unsubscribe example.');
INSERT INTO mails (title, eyebrow, subtitle, byline_name, byline_date, blocks, audience_id, status) VALUES
  ('The desk mat is here', 'NEW IN THE SHOP', 'Four things for a tidier desk.', 'Northlight Supply', date('now'),
   '[{"id":"mat-title","type":"heading","level":1,"text":"The desk mat is here"},{"id":"mat-intro","type":"text","md":"The Merino Wool Desk Mat is in the shop for $54. It is 900 by 400 mm of 4 mm felt, with a rubber base that keeps it in place. It goes well with:"},{"id":"mat-list","type":"list","ordered":false,"items":["Anodized Keycap Set, $64. For Cherry MX layouts.","Matte Ceramic Mug, $28. Holds 12 oz.","Ripstop Field Tote, $68. Has a padded sleeve for a 16-inch laptop."]},{"id":"mat-close","type":"text","md":"US orders over $100 ship free."}]',
   'audience-customers', 'draft'),
  ('How to pick your hoodie size', 'FIT NOTES', 'Three checks before you order.', 'Northlight Supply', date('now'),
   '[{"id":"fit-title","type":"heading","level":1,"text":"How to pick your hoodie size"},{"id":"fit-intro","type":"text","md":"The Monolith Heavyweight Hoodie comes in S to XL and is cut roomy. Before you order:"},{"id":"fit-list","type":"list","ordered":true,"items":["Lay a hoodie you like flat and measure across the chest.","Take one size down if you want a close fit.","Still unsure? You can exchange it free within 30 days."]}]',
   'audience-customers', 'draft');

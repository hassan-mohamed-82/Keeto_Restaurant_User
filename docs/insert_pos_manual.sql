-- ============================================================
-- Add by hand: financial accounts (cash + card), a POS and a cashier
-- Needs the POS migrations up to add_pos_shifts_sessions.sql.
-- 1) Fill step 1 only.  2) Run the whole file in one go.
-- If any INSERT fails, run ROLLBACK; and nothing is saved.
-- ============================================================

-- To find the branch id:
-- SELECT b.id, b.name, r.name AS restaurant FROM branches b JOIN restaurants r ON r.id = b.restaurant_id;

-- ---------- Step 1: your values ----------
SET @branch_id        = '19003ad6-324a-491b-a223-5bcd4b6b5005';

SET @pos_name         = 'Front counter';
SET @pos_name_ar      = 'كاشير المدخل';
SET @opening_cash     = 500.00;               -- cash in the drawer now, or 0
SET @card_name        = 'Visa machine';

SET @cashier_name     = 'Ahmed Ali';
SET @cashier_username = 'ahmed4821';          -- has a letter, no @, not used before
SET @cashier_phone    = '01005550147';        -- digits only, not used before
SET @cashier_email    = NULL;                 -- or 'ahmed@example.com', not used before
-- bcrypt hash, NOT the password itself. To make one, run in the project folder:
--   node -p "require('bcrypt').hashSync('YOUR_PASSWORD', 10)"
SET @password_hash    = '$2b$10$EYXC7BiYb8LDPMHocjM2M.H.De/ElAdIMA37BjM3qIGw43s6UcWxS';
-- Extra permissions, for example '["pos.order.cancel","pos.order.refund"]'. All of them:
-- pos.order.cancel, pos.order.refund, pos.order.void, pos.drawer.cash_movement, pos.reports.view
SET @roles            = '[]';

-- ---------- Step 2: run as it is ----------
SET @cash_account_id = UUID();
SET @card_account_id = UUID();
SET @pos_id          = UUID();
SET @cashier_man_id  = UUID();

-- The restaurant comes from the branch. It stays NULL, and the first INSERT fails,
-- if the branch id is wrong, the hash is not bcrypt, or the opening cash is negative.
SET @restaurant_id = NULL;
SELECT restaurant_id INTO @restaurant_id
FROM branches
WHERE id = CAST(@branch_id AS BINARY)
  AND @password_hash LIKE '$2%' AND CHAR_LENGTH(@password_hash) = 60
  AND @opening_cash >= 0;

START TRANSACTION;

-- Cash account: the drawer of this POS only
INSERT INTO `FinancialAccounts` (`id`, `name`, `restaurant_id`, `branch_id`, `is_active`, `balance`, `in_pos`, `type`)
VALUES (@cash_account_id, CONCAT('Cash - ', @pos_name), @restaurant_id, @branch_id, 1, @opening_cash, 1, 'cash');

-- Card account: can be linked to more than one POS. type: card, wallet or bank
INSERT INTO `FinancialAccounts` (`id`, `name`, `restaurant_id`, `branch_id`, `is_active`, `balance`, `in_pos`, `type`)
VALUES (@card_account_id, @card_name, @restaurant_id, @branch_id, 1, 0.00, 1, 'card');

-- POS
INSERT INTO `cashiers` (`id`, `restaurant_id`, `name`, `ar_name`, `status`, `branch_id`, `cashier_active`, `financial_account_id`)
VALUES (@pos_id, @restaurant_id, @pos_name, @pos_name_ar, 'active', @branch_id, 1, @cash_account_id);

-- Link the card account to the POS (the cash account is already in the POS row)
INSERT INTO `cashier_financial_accounts` (`cashier_id`, `financial_account_id`)
VALUES (@pos_id, @card_account_id);

-- The opening cash as a movement, so the balance and the cash report agree
INSERT INTO `financial_transactions`
  (`id`, `restaurant_id`, `branch_id`, `cashier_id`, `financial_account_id`, `type`, `direction`, `amount`, `balance_after`, `note`)
SELECT UUID(), @restaurant_id, @branch_id, @pos_id, @cash_account_id, 'opening_balance', 'in', @opening_cash, @opening_cash, 'Opening balance'
FROM DUAL
WHERE @opening_cash > 0;

-- Cashier (the person who logs in)
INSERT INTO `cashier_men`
  (`id`, `restaurant_id`, `branch_id`, `name`, `user_name`, `phone`, `email`, `password`, `roles`, `report_perimission`, `status`)
VALUES
  (@cashier_man_id, @restaurant_id, @branch_id, @cashier_name, @cashier_username, @cashier_phone, @cashier_email, @password_hash, @roles, '[]', 1);

COMMIT;

-- ---------- Step 3: check ----------
SELECT c.id AS pos_id, c.name AS pos, a.id AS cash_account_id, a.name AS cash_account, a.balance AS cash
FROM cashiers c JOIN `FinancialAccounts` a ON a.id = c.financial_account_id
WHERE c.id = CAST(@pos_id AS BINARY);

SELECT id AS cashier_man_id, name, user_name, phone, email, roles, status
FROM cashier_men WHERE id = CAST(@cashier_man_id AS BINARY);

-- The cashier also needs an active shift that covers the time now:
SELECT id, name, `from`, `to`, status FROM shifts WHERE branch_id = CAST(@branch_id AS BINARY);

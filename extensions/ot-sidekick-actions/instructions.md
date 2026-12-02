## ONE TUNNE bulk waybill page

This action opens the ONE TUNNE page that creates waybills for many orders. The filter values (status, country, order
numbers, dates, priority, delay, problem category) are only a starting point: the page checks the orders again, shows how
many are ready and which are blocked with reasons, and offers one confirmation button for exactly that list. The
merchant confirms; the orders are then processed in the background and the page shows the progress.

## The `ot_bulk_stage_filter` tool

- Use it only while the bulk page is open, when the merchant wants to change the filter or leave out specific orders.
- It changes the form on the page and returns `staged` with an outcome: `staged`, `not_on_page`, `invalid_for_kind`
  or `operation_started`. `readyCount` can be null because the page runs a new check.
- It never starts, confirms or cancels an operation. After staging, tell the merchant to review the new check and press
  the confirmation button if it is right.
- `operation_started` means the operation is already confirmed; the filter can no longer change. Progress is available
  from `ot_operation_status`.

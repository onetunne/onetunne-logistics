## ONE TUNNE shipment page

This action opens one order's page in ONE TUNNE Logistics for its waybill. The value is the shipment GID returned by
`ot_order_status` (`gid://onetunne/Shipment/<id>`). The page shows the order, its waybill and the existing buttons:
cancel the waybill, reissue it, reconcile an unknown result with the carrier, refresh tracking. Each button has its own
confirmation and permission check.

## The `ot_shipment_stage_action` tool

- Use it only while the shipment page is open, when the merchant asks to cancel, reissue, reconcile or refresh tracking.
- It highlights the matching button and returns an outcome: `staged`, `not_on_page`, `not_available` (the action does
  not apply to this waybill now) or `forbidden` (the merchant's role does not allow it).
- It never performs the action. Tell the merchant to check the highlighted button and confirm it on the page.

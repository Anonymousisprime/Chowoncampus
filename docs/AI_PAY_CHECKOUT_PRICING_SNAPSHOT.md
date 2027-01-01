# Checkout pricing snapshot

The current checkout route calculates item, packaging, delivery, room-delivery, student service fee, and total values on the server. This module records that breakdown in integer kobo with a version and merchant identity, and rejects inconsistent arithmetic.

This snapshot is **not** a payout allocation. It intentionally does not decide whether delivery charges, service fees, packaging, or any other component belongs to the merchant, agent, or platform. It does not create a transfer request, approve a beneficiary, or confirm that customer funds were collected.

The legacy checkout currently represents one merchant per order. Multi-merchant checkout requires a separate verified item-to-merchant mapping and an explicit fee ownership/settlement policy. AI Pay must not infer a merchant payable from the snapshot total.

Before using snapshots for payout allocation, an authorized business representative must approve the pricing and settlement policy and the implementation must be reviewed and tested against real order cases in a staging database. Live transfers remain disabled.

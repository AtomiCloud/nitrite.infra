GRANT SELECT ("Status","ExpiresAt","PaidAt","PaidAmount") ON "PayNowOrders" TO :"role";
GRANT SELECT ("Status","Amount") ON "PayNowRefunds" TO :"role";

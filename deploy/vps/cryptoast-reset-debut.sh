#!/bin/sh
# Live start: drops every miner connection on the relay so each machine reconnects with a new session.
# Machines then start the live ranking at 0. Miners reconnect by themselves within seconds.
F="( sport = :3333 or sport = :3443 or sport = :4444 )"
LOG=/root/reset-debut.log
echo "$(date -u +%FT%TZ) avant: $(ss -Htn state established "$F" | wc -l) connexions" >> $LOG
echo "$(date -u +%FT%TZ) coupées: $(ss -K -Htn state established "$F" | wc -l)" >> $LOG
sleep 60
echo "$(date -u +%FT%TZ) 60 s après: $(ss -Htn state established "$F" | wc -l) connexions" >> $LOG

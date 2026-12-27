!macro customInstall
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="Rasava Orbit LAN Hub (TCP 47890)"'
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="Rasava Orbit mDNS Discovery (UDP 5353)"'

  ; Scope rules to Rasava bridge binary + local subnet only, allowing both Private and Public Wi-Fi profiles
  nsExec::ExecToLog 'netsh advfirewall firewall add rule name="Rasava Orbit LAN Hub (TCP 47890)" dir=in action=allow program="$INSTDIR\resources\bin\rasava-pos-bridge.exe" protocol=TCP localport=47890 remoteip=localsubnet profile=private,public'
  nsExec::ExecToLog 'netsh advfirewall firewall add rule name="Rasava Orbit mDNS Discovery (UDP 5353)" dir=in action=allow program="$INSTDIR\resources\bin\rasava-pos-bridge.exe" protocol=UDP localport=5353 remoteip=localsubnet profile=private,public'
!macroend

!macro customUnInstall
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="Rasava Orbit LAN Hub (TCP 47890)"'
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="Rasava Orbit mDNS Discovery (UDP 5353)"'
!macroend

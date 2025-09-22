'use client';

// WebRTC Debug Utilities
export function debugWebRTCConnection(peerConnection: RTCPeerConnection, peerId?: string) {
  const prefix = peerId ? `[${peerId}] ` : '';
  
  peerConnection.onconnectionstatechange = () => {
    console.log(`${prefix}Connection state:`, peerConnection.connectionState);
  };

  peerConnection.oniceconnectionstatechange = () => {
    console.log(`${prefix}ICE connection state:`, peerConnection.iceConnectionState);
  };

  peerConnection.onicegatheringstatechange = () => {
    console.log(`${prefix}ICE gathering state:`, peerConnection.iceGatheringState);
  };

  peerConnection.onsignalingstatechange = () => {
    console.log(`${prefix}Signaling state:`, peerConnection.signalingState);
  };

  peerConnection.onicecandidateerror = (event) => {
    console.error(`${prefix}ICE candidate error:`, event);
  };

  peerConnection.onerror = (event) => {
    console.error(`${prefix}PeerConnection error:`, event);
  };
}

export function logMediaStreamInfo(stream: MediaStream, label: string) {
  console.log(`${label} MediaStream:`, {
    id: stream.id,
    active: stream.active,
    audioTracks: stream.getAudioTracks().length,
    videoTracks: stream.getVideoTracks().length,
    tracks: stream.getTracks().map(track => ({
      id: track.id,
      kind: track.kind,
      enabled: track.enabled,
      readyState: track.readyState,
      label: track.label
    }))
  });
}

export function checkBrowserSupport() {
  const support = {
    getUserMedia: !!navigator.mediaDevices?.getUserMedia,
    RTCPeerConnection: !!window.RTCPeerConnection,
    WebRTC: !!(window.RTCPeerConnection || window.webkitRTCPeerConnection || window.mozRTCPeerConnection)
  };
  
  console.log('Browser WebRTC Support:', support);
  return support;
}

export function testLocalMedia() {
  return navigator.mediaDevices.getUserMedia({ video: true, audio: true })
    .then(stream => {
      console.log('Local media test successful');
      logMediaStreamInfo(stream, 'Local');
      return stream;
    })
    .catch(error => {
      console.error('Local media test failed:', error);
      throw error;
    });
}

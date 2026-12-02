import QtQuick
import QtQuick.Layouts
import "Components"
import "Pages"
import "theme.js" as T

// Stronghold Link — 瑞士国际主义风格 Qt6 QML 主窗口（低内存优化版）
// 内存优化：零 Canvas 离屏纹理 / NativeTextRendering / 抽屉与弹窗按需 Loader 懒加载 / 失焦自动暂停动效
Window {
    id: root

    flags: Qt.Window | Qt.FramelessWindowHint
    x: (typeof initialX !== "undefined") ? initialX : 120
    y: (typeof initialY !== "undefined") ? initialY : 80
    width: (typeof initialWidth !== "undefined" && initialWidth > 0) ? initialWidth : 1080
    height: (typeof initialHeight !== "undefined" && initialHeight > 0) ? initialHeight : 680
    minimumWidth: 880
    minimumHeight: 580
    visible: true
    color: T.BG
    title: "Stronghold Link"

    // 窗口失焦或最小化时自动冻结所有循环动效，降低后台 CPU/GPU/内存唤醒
    readonly property bool animating: root.visible && root.visibility !== Window.Minimized && root.active

    property bool isMaximized: false
    property int savedX: x
    property int savedY: y
    property int savedW: width
    property int savedH: height

    function toggleMaximize() {
        var availW = (typeof screenAvailableWidth !== "undefined" && screenAvailableWidth > 0) ? screenAvailableWidth : 1920
        var availH = (typeof screenAvailableHeight !== "undefined" && screenAvailableHeight > 0) ? screenAvailableHeight : 1040
        if (!isMaximized) {
            savedX = x; savedY = y; savedW = width; savedH = height
            // 留出 1px 高度避免 Windows DWM 把无边框窗口误判为独占全屏（从而触发 NVIDIA 浮窗与交换链模糊）
            x = 0; y = 0; width = availW; height = availH - 1
            isMaximized = true
        } else {
            x = savedX; y = savedY; width = savedW; height = savedH
            isMaximized = false
        }
    }

    property var roomState: ({
        identity: { steamReady: false, steamId: "", name: "正在读取 Steam…", avatar: "" },
        connectionState: "disconnected",
        error: null,
        inRoom: false,
        lobbyId: "",
        isOwner: false,
        members: [],
        tunnel: { enabled: false, gamePort: 25565, gameProto: "tcp", targetProcess: "", localAddress: "10.126.126.1:25565" },
        settings: { gamePort: 25565, gameProto: "tcp", targetProcess: "", relayNodes: [] },
        diagnostics: { engine: "easytier", dataplaneState: "idle", virtualIp: "", logs: [] }
    })

    property bool busy: false
    property bool settingsOpen: false
    property bool settingsMounted: false
    property bool processPickerOpen: false
    property bool processPickerMounted: false
    property bool scanningProcesses: false
    property bool discoveringRelays: false
    property var scannedProcesses: []
    property var friendsList: []

    onSettingsOpenChanged: if (settingsOpen) settingsMounted = true
    onProcessPickerOpenChanged: if (processPickerOpen) processPickerMounted = true

    property int pendingInitId: 0
    property int pendingActionId: 0
    property int pendingInviteId: 0
    property int pendingScanId: 0
    property int pendingFriendsId: 0
    property int pendingDiscoverId: 0

    TextEdit { id: clipboardHelper; visible: false }

    function copyText(str) {
        clipboardHelper.text = str
        clipboardHelper.selectAll()
        clipboardHelper.copy()
    }

    function applyState(next) {
        if (!next || typeof next !== "object") return
        var wasInRoom = Boolean(roomState.inRoom)
        roomState = next
        if (!wasInRoom && next.inRoom) refreshFriends()
    }

    function openProcessPicker() {
        processPickerOpen = true
        refreshProcesses()
    }

    function refreshProcesses() {
        if (!bridge.ready) return
        scanningProcesses = true
        pendingScanId = bridge.call("room.scanProcesses", {})
    }

    function refreshFriends() {
        if (!bridge.ready) return
        pendingFriendsId = bridge.call("room.friends", {})
    }

    function selectProcess(proc) {
        processPickerOpen = false
        bridge.call("room.updateSettings", {
            gamePort: Number(proc.port) || 25565,
            gameProto: String(proc.protocol || "tcp").toLowerCase(),
            targetProcess: String(proc.displayName || proc.process || "")
        })
    }

    Connections {
        target: bridge

        function onReadyChanged() {
            if (typeof initialPage !== "undefined" && initialPage === "room") return
            if (bridge.ready) {
                root.pendingInitId = bridge.call("room.init", {})
                root.refreshProcesses()
            }
        }

        function onBackendEvent(name, payload) {
            if (name === "room.state" && payload) {
                root.applyState(payload)
            } else if (name === "room.join-requested" && payload && payload.lobbyId) {
                root.busy = true
                root.pendingActionId = bridge.call("room.join", { lobbyId: payload.lobbyId })
            }
        }

        function onResponse(id, ok, result, code, message) {
            if (id === root.pendingActionId) { root.busy = false; root.pendingActionId = 0 }
            if (id === root.pendingScanId) {
                root.scanningProcesses = false; root.pendingScanId = 0
                if (result && result.processes) root.scannedProcesses = result.processes
            }
            if (id === root.pendingFriendsId) {
                root.pendingFriendsId = 0
                if (result && result.friends) root.friendsList = result.friends
            }
            if (id === root.pendingDiscoverId) {
                root.discoveringRelays = false; root.pendingDiscoverId = 0
            }
            if (result && result.state) root.applyState(result.state)
            if (id === root.pendingInviteId) {
                root.pendingInviteId = 0
                if (result && result.friends) root.friendsList = result.friends
            }
        }
    }

    Component.onCompleted: {
        // 支持 --page room 预览验收房间页排版（不影响正常启动）
        if (typeof initialPage !== "undefined" && initialPage === "room") {
            roomState = {
                identity: { steamReady: true, steamId: "76561198000000001", name: "icts", avatar: "" },
                connectionState: "connected",
                error: null,
                authUrl: "",
                inRoom: true,
                lobbyId: "109775241840643818",
                isOwner: true,
                members: [
                    { steamId: "76561198000000001", name: "icts", avatar: "", owner: true, self: true, latencyMs: 0, direct: true },
                    { steamId: "76561198000000002", name: "Alice", avatar: "", owner: false, self: false, latencyMs: 22, direct: true }
                ],
                tunnel: { enabled: true, gamePort: 25565, gameProto: "tcp", targetProcess: "Minecraft", localAddress: "127.0.0.1:25565" },
                settings: { gamePort: 25565, gameProto: "tcp", targetProcess: "Minecraft", controlURL: "" },
                diagnostics: { engine: "tsnet", dataplaneState: "ready", virtualIp: "100.64.0.10", logs: [] }
            }
            friendsList = [
                { steamId: "76561198000000002", name: "Alice", avatar: "", online: true, stateName: "在线" },
                { steamId: "76561198000000003", name: "Bob", avatar: "", online: true, stateName: "在线" }
            ]
            return
        }
        if (bridge.ready) {
            root.pendingInitId = bridge.call("room.init", {})
            root.refreshProcesses()
        }
    }

    // 1px 细腻外框（零 Canvas，内存极省）
    Rectangle {
        anchors.fill: parent
        color: T.BG
        border.width: 1
        border.color: T.BORDER

        ColumnLayout {
            anchors.fill: parent
            anchors.margins: 1
            spacing: 0

            TopStatusBar {
                Layout.fillWidth: true
                windowRef: root
                animating: root.animating
                steamName: root.roomState.identity ? root.roomState.identity.name : "未连接 Steam"
                steamAvatar: root.roomState.identity ? (root.roomState.identity.avatar || "") : ""
                connectionState: root.roomState.connectionState || "disconnected"
                settingsOpen: root.settingsOpen
                isMaximized: root.isMaximized
                onToggleSettings: root.settingsOpen = !root.settingsOpen
                onToggleMaximize: root.toggleMaximize()
            }

            AlertStrip {
                Layout.fillWidth: true
                errorText: root.roomState.error ? String(root.roomState.error) : ""
                onRetryClicked: {
                    root.busy = true
                    root.pendingActionId = bridge.call("room.retry", {})
                }
            }

            // 主视图区：平滑水平/透明度机械过渡
            Item {
                Layout.fillWidth: true
                Layout.fillHeight: true
                clip: true

                IdleView {
                    anchors.top: parent.top
                    anchors.bottom: parent.bottom
                    width: parent.width
                    x: root.roomState.inRoom ? -24 : 0
                    opacity: root.roomState.inRoom ? 0.0 : 1.0
                    visible: opacity > 0.01
                    animating: root.animating && !root.roomState.inRoom
                    busy: root.busy
                    connectionState: root.roomState.connectionState || "disconnected"
                    gamePort: root.roomState.settings ? (root.roomState.settings.gamePort || 25565) : 25565
                    targetProcess: root.roomState.settings ? (root.roomState.settings.targetProcess || "") : ""
                    processes: root.scannedProcesses
                    scanningProcesses: root.scanningProcesses

                    Behavior on opacity { NumberAnimation { duration: T.DUR_BASE; easing.type: Easing.OutCubic } }
                    Behavior on x { NumberAnimation { duration: T.DUR_DRAWER; easing.type: Easing.BezierSpline; easing.bezierCurve: T.EASE_OUT } }

                    onRefreshProcesses: root.refreshProcesses()
                    onSelectProcess: function(proc) { root.selectProcess(proc) }
                    onCreateRoom: {
                        root.busy = true
                        root.pendingActionId = bridge.call("room.create", {
                            gamePort: root.roomState.settings ? root.roomState.settings.gamePort : 25565,
                            gameProto: root.roomState.settings ? root.roomState.settings.gameProto : "tcp",
                            targetProcess: root.roomState.settings ? (root.roomState.settings.targetProcess || "") : ""
                        })
                    }
                    onJoinRoom: function(lobbyId) {
                        root.busy = true
                        root.pendingActionId = bridge.call("room.join", { lobbyId: lobbyId })
                    }
                }

                RoomView {
                    anchors.top: parent.top
                    anchors.bottom: parent.bottom
                    width: parent.width
                    x: root.roomState.inRoom ? 0 : 24
                    opacity: root.roomState.inRoom ? 1.0 : 0.0
                    visible: opacity > 0.01
                    animating: root.animating && Boolean(root.roomState.inRoom)
                    lobbyId: root.roomState.lobbyId || ""
                    isOwner: Boolean(root.roomState.isOwner)
                    connectionState: root.roomState.connectionState || "connected"
                    members: root.roomState.members || []
                    tunnelEnabled: root.roomState.tunnel ? Boolean(root.roomState.tunnel.enabled) : false
                    localAddress: root.roomState.tunnel ? (root.roomState.tunnel.localAddress || "127.0.0.1:25565") : "127.0.0.1:25565"
                    gamePort: root.roomState.tunnel ? (root.roomState.tunnel.gamePort || 25565) : 25565
                    targetProcess: root.roomState.tunnel ? (root.roomState.tunnel.targetProcess || "") : ""
                    friendsList: root.friendsList

                    Behavior on opacity { NumberAnimation { duration: T.DUR_BASE; easing.type: Easing.OutCubic } }
                    Behavior on x { NumberAnimation { duration: T.DUR_DRAWER; easing.type: Easing.BezierSpline; easing.bezierCurve: T.EASE_OUT } }

                    onPickProcess: root.openProcessPicker()
                    onRefreshFriends: root.refreshFriends()
                    onInviteOverlay: { root.pendingInviteId = bridge.call("room.inviteOverlay", {}) }
                    onInviteFriend: function(steamId) { bridge.call("room.inviteFriend", { steamId: steamId }) }
                    onToggleTunnel: function(enabled) { root.pendingActionId = bridge.call("room.toggleTunnel", { enabled: enabled }) }
                    onLeaveRoom: { root.pendingActionId = bridge.call("room.leave", {}) }
                    onCopyAddress: function(addr) { root.copyText(addr) }
                }
            }
        }

        // 懒加载 + 对称退出动画：进程切换弹窗（退出动画播完后自动卸载释内存）
        Loader {
            anchors.fill: parent
            active: root.processPickerMounted
            source: "Components/ProcessPickerSheet.qml"
            onLoaded: {
                item.open = Qt.binding(function() { return root.processPickerOpen })
                item.loading = Qt.binding(function() { return root.scanningProcesses })
                item.processes = Qt.binding(function() { return root.scannedProcesses })
                item.selectedPort = Qt.binding(function() { return root.roomState.settings ? (root.roomState.settings.gamePort || 25565) : 25565 })
                item.closeRequested.connect(function() { root.processPickerOpen = false })
                item.exited.connect(function() { root.processPickerMounted = false })
                item.refreshRequested.connect(function() { root.refreshProcesses() })
                item.processSelected.connect(function(proc) { root.selectProcess(proc) })
            }
        }

        // 懒加载 + 对称退出动画：右侧设置抽屉（退出动画播完后自动卸载释内存）
        Loader {
            anchors.fill: parent
            active: root.settingsMounted
            source: "Components/SettingsDrawer.qml"
            onLoaded: {
                item.open = Qt.binding(function() { return root.settingsOpen })
                item.gamePort = Qt.binding(function() { return root.roomState.settings ? (root.roomState.settings.gamePort || 25565) : 25565 })
                item.gameProto = Qt.binding(function() { return root.roomState.settings ? (root.roomState.settings.gameProto || "tcp") : "tcp" })
                item.relayNodes = Qt.binding(function() { return root.roomState.settings ? (root.roomState.settings.relayNodes || []) : [] })
                item.discoveringRelays = Qt.binding(function() { return root.discoveringRelays })
                item.diagnostics = Qt.binding(function() { return root.roomState.diagnostics || ({}) })
                item.closeRequested.connect(function() { root.settingsOpen = false })
                item.exited.connect(function() { root.settingsMounted = false })
                item.saveSettings.connect(function(settings) { bridge.call("room.updateSettings", settings) })
                item.discoverRelaysRequested.connect(function() {
                    root.discoveringRelays = true
                    root.pendingDiscoverId = bridge.call("room.discoverRelays", { forceRefresh: true })
                })
            }
        }

        // 无边框窗口四边 + 右下角缩放手柄
        MouseArea { anchors.right: parent.right; anchors.top: parent.top; anchors.bottom: parent.bottom; width: 5; cursorShape: Qt.SizeHorCursor; onPressed: root.startSystemResize(Qt.RightEdge) }
        MouseArea { anchors.left: parent.left; anchors.top: parent.top; anchors.bottom: parent.bottom; width: 5; cursorShape: Qt.SizeHorCursor; onPressed: root.startSystemResize(Qt.LeftEdge) }
        MouseArea { anchors.bottom: parent.bottom; anchors.left: parent.left; anchors.right: parent.right; height: 5; cursorShape: Qt.SizeVerCursor; onPressed: root.startSystemResize(Qt.BottomEdge) }
        MouseArea { anchors.right: parent.right; anchors.bottom: parent.bottom; width: 12; height: 12; cursorShape: Qt.SizeFDiagCursor; onPressed: root.startSystemResize(Qt.RightEdge | Qt.BottomEdge) }
    }
}

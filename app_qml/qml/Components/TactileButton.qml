import QtQuick
import "../theme.js" as T

// emil-design-eng + apple-design 按钮：pointer-down 零延迟 scale(0.97) + 强 ease-out 贝塞尔曲线
Rectangle {
    id: btn

    property string text: ""
    property string variant: "primary" // primary (Ink) | accent (Cobalt) | secondary | ghost
    property bool disabled: false
    property int fontSize: 13

    signal clicked()

    implicitHeight: 42
    radius: T.RADIUS_SM
    scale: area.pressed && !disabled ? 0.97 : 1.0

    Behavior on scale {
        NumberAnimation {
            duration: T.DUR_PRESS
            easing.type: Easing.BezierSpline
            easing.bezierCurve: T.EASE_OUT
        }
    }

    color: {
        if (disabled) return variant === "primary" || variant === "accent" ? "#94A3B8" : T.SURFACE_TINT
        if (variant === "primary") return area.containsMouse ? T.INK_HOVER : T.INK
        if (variant === "accent") return area.containsMouse ? T.ACCENT_HOVER : T.ACCENT
        if (variant === "secondary") return area.containsMouse ? T.SURFACE_HOVER : T.SURFACE
        return area.containsMouse ? T.SURFACE_TINT : "transparent"
    }

    Behavior on color {
        ColorAnimation { duration: T.DUR_FAST; easing.type: Easing.OutCubic }
    }

    border.width: variant === "secondary" ? 1 : 0
    border.color: area.containsMouse && !disabled ? T.BORDER_STRONG : T.BORDER

    Behavior on border.color {
        ColorAnimation { duration: T.DUR_FAST }
    }

    Rectangle {
        visible: btn.variant !== "ghost"
        anchors.left: parent.left; anchors.right: parent.right; anchors.bottom: parent.bottom
        anchors.leftMargin: 2; anchors.rightMargin: 2
        height: 1.5; radius: 1
        color: btn.variant === "secondary" ? "#0E0F172A" : "#22000000"
        opacity: area.pressed ? 0.0 : 1.0
        Behavior on opacity { NumberAnimation { duration: 90 } }
    }

    Text {
        anchors.centerIn: parent
        text: btn.text
        font.family: T.FONT_SANS
        font.pixelSize: btn.fontSize
        font.weight: btn.variant === "primary" || btn.variant === "accent" ? Font.DemiBold : Font.Medium
        color: {
            if (btn.disabled) return btn.variant === "primary" || btn.variant === "accent" ? "#F1F5F9" : T.TEXT_MUTED
            if (btn.variant === "primary" || btn.variant === "accent") return "#FFFFFF"
            return T.TEXT_PRIMARY
        }
    }

    MouseArea {
        id: area
        anchors.fill: parent
        hoverEnabled: true
        enabled: !btn.disabled
        cursorShape: Qt.PointingHandCursor
        onClicked: btn.clicked()
    }
}

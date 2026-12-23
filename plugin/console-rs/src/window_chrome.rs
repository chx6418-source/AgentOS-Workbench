use egui::{Context,Rect,ViewportBuilder,ViewportCommand,PointerButton,Color32,Stroke,Pos2,CursorIcon,ResizeDirection};

#[derive(Clone,Copy)]
pub struct Layout {
    pub drag:Rect,
    pub minimize:Rect,
    pub maximize:Rect,
    pub close:Rect,
}

pub fn install(cc:&eframe::CreationContext<'_>){
    crate::native_resize::install(cc);
    #[cfg(target_os="windows")]
    {
        use raw_window_handle::{HasWindowHandle,RawWindowHandle};
        use windows_sys::Win32::Graphics::Dwm::{DwmSetWindowAttribute,DWMWA_WINDOW_CORNER_PREFERENCE,DWMWCP_ROUND};
        if let Ok(handle)=cc.window_handle(){if let RawWindowHandle::Win32(handle)=handle.as_raw(){
            let preference=DWMWCP_ROUND;
            // This is an OS preference, not a custom window region. Unsupported
            // Windows versions/policies retain their normal frame and resizing.
            let _=unsafe{DwmSetWindowAttribute(handle.hwnd.get(),DWMWA_WINDOW_CORNER_PREFERENCE as u32,(&preference as *const i32).cast(),std::mem::size_of_val(&preference) as u32)};
        }}
    }
}

pub fn native_viewport()->ViewportBuilder {
    ViewportBuilder::default().with_inner_size([1180.0,800.0]).with_min_inner_size([880.0,600.0]).with_title("CetaMesh · AgentOS 工作台")
        .with_decorations(false).with_resizable(true)
}

pub fn show(ctx:&Context)->Layout {
    let p=crate::appearance::palette(ctx.style().visuals.dark_mode);
    let maximized=ctx.input(|i|i.viewport().maximized.unwrap_or(false));
    let layout=egui::TopBottomPanel::top("custom-window-titlebar").exact_height(crate::appearance::CAPTION_HEIGHT).resizable(false).show_separator_line(false)
        .frame(egui::Frame::none().fill(p.sidebar)).show(ctx,|ui|{
            let rect=ui.max_rect();ui.set_min_size(rect.size());
            // Keep controls inset from the native edge/corner resize strips.
            let controls_left=rect.right()-116.0;
            let button=|index:f32|Rect::from_center_size(egui::pos2(controls_left+16.0+36.0*index,rect.center().y),egui::vec2(32.0,28.0));
            let layout=Layout{drag:Rect::from_min_max(rect.min,egui::pos2(controls_left-8.0,rect.bottom())),minimize:button(0.0),maximize:button(1.0),close:button(2.0)};
            let drag=ui.interact(layout.drag,ui.id().with("window-drag"),egui::Sense{focusable:false,..egui::Sense::click_and_drag()});
            if drag.double_clicked_by(PointerButton::Primary){ctx.send_viewport_cmd(ViewportCommand::Maximized(!maximized));}
            else if drag.drag_started_by(PointerButton::Primary)||(drag.is_pointer_button_down_on()&&ctx.input(|i|i.pointer.button_pressed(PointerButton::Primary))){ctx.send_viewport_cmd(ViewportCommand::StartDrag);}
            let brand=ui.painter().layout_no_wrap(crate::appearance::BRAND_NAME.into(),egui::FontId::proportional(crate::appearance::BRAND_SIZE),p.text);
            let brand_rect=Rect::from_min_size(egui::pos2(rect.left()+24.0,crate::appearance::SHELL_TOP),brand.size());
            // Keep the brand accessible while sharing the native drag region.
            ui.allocate_ui_at_rect(brand_rect,|ui|{
                ui.add(egui::Label::new(egui::RichText::new(crate::appearance::BRAND_NAME).size(crate::appearance::BRAND_SIZE).strong().color(p.text)).wrap_mode(egui::TextWrapMode::Extend));
            });
            let title_left=brand_rect.right()+16.0;
            let title=ui.painter().layout_no_wrap("AgentOS 工作台".into(),egui::FontId::proportional(crate::appearance::CAPTION_SIZE),p.muted);
            // Different font sizes and Latin/CJK glyphs have different ink
            // offsets. Align the painted tops, retaining native text metrics.
            let title_y=crate::appearance::SHELL_TOP+brand.mesh_bounds.top()-title.mesh_bounds.top();
            // A small, font-independent separator sits midway between titles.
            let separator=egui::pos2(brand_rect.right()+8.0,crate::appearance::SHELL_TOP+brand.mesh_bounds.center().y);
            ui.painter().with_clip_rect(layout.drag).circle_filled(separator,1.5,p.muted);
            ui.painter().with_clip_rect(layout.drag).galley(egui::pos2(title_left,title_y),title,p.muted);
            for (index,hit,label) in [(0,layout.minimize,"最小化"),(1,layout.maximize,if maximized{"还原"}else{"最大化"}),(2,layout.close,"关闭工作台")]{
                let response=ui.interact(hit,ui.id().with(("caption",index)),egui::Sense::click());
                response.widget_info(||egui::WidgetInfo::labeled(egui::WidgetType::Button,true,label));
                let hovered=response.hovered();
                let close_fill=if ui.visuals().dark_mode{Color32::from_rgb(65,39,41)}else{Color32::from_rgb(250,232,231)};
                let fill=if hovered&&index==2{close_fill}else if hovered{p.selected}else{p.sidebar};
                if hovered{ui.painter().rect_filled(hit,8.0,fill);}
                if response.has_focus(){ui.painter().rect_stroke(hit.shrink(1.0),7.0,Stroke::new(1.0_f32,p.accent_text));}
                let ink=if hovered&&index==2{p.error}else{p.muted};let stroke=Stroke::new(1.35_f32,ink);let center=hit.center();
                match index{
                    0=>{ui.painter().line_segment([center+egui::vec2(-4.0,0.0),center+egui::vec2(4.0,0.0)],stroke);},
                    1=>{let square=Rect::from_center_size(center,egui::vec2(9.0,9.0));if maximized{ui.painter().rect_stroke(square.translate(egui::vec2(1.5,-1.5)),1.5,stroke);let front=square.translate(egui::vec2(-1.0,1.0));ui.painter().rect_filled(front,1.5,fill);ui.painter().rect_stroke(front,1.5,stroke);}else{ui.painter().rect_stroke(square,2.0,stroke);}},
                    _=>{ui.painter().line_segment([center+egui::vec2(-3.5,-3.5),center+egui::vec2(3.5,3.5)],stroke);ui.painter().line_segment([center+egui::vec2(-3.5,3.5),center+egui::vec2(3.5,-3.5)],stroke);},
                }
                if response.clicked(){ctx.send_viewport_cmd(match index{0=>ViewportCommand::Minimized(true),1=>ViewportCommand::Maximized(!maximized),_=>ViewportCommand::Close});}
                response.on_hover_text(label);
            }
            layout
        }).inner;
    if !maximized&&!crate::native_resize::active(ctx){resize_edges(ctx);}
    layout
}

fn resize_edges(ctx:&Context){
    let rect=ctx.screen_rect();let left=rect.left();let right=rect.right();let top=rect.top();let bottom=rect.bottom();
    let region=|a:[f32;2],b:[f32;2]|Rect::from_min_max(Pos2::from(a),Pos2::from(b));
    let edges=[
        (ResizeDirection::NorthWest,CursorIcon::ResizeNwSe,region([left,top],[left+10.0,top+10.0])),
        (ResizeDirection::NorthEast,CursorIcon::ResizeNeSw,region([right-10.0,top],[right,top+10.0])),
        (ResizeDirection::SouthWest,CursorIcon::ResizeNeSw,region([left,bottom-10.0],[left+10.0,bottom])),
        (ResizeDirection::SouthEast,CursorIcon::ResizeNwSe,region([right-10.0,bottom-10.0],[right,bottom])),
        (ResizeDirection::West,CursorIcon::ResizeHorizontal,region([left,top+10.0],[left+5.0,bottom-10.0])),
        (ResizeDirection::East,CursorIcon::ResizeHorizontal,region([right-5.0,top+10.0],[right,bottom-10.0])),
        (ResizeDirection::North,CursorIcon::ResizeVertical,region([left+10.0,top],[right-10.0,top+5.0])),
        (ResizeDirection::South,CursorIcon::ResizeVertical,region([left+10.0,bottom-5.0],[right-10.0,bottom])),
    ];
    for (index,(direction,cursor,rect)) in edges.into_iter().enumerate(){
        egui::Area::new(egui::Id::new(("window-resize",index))).order(egui::Order::Foreground).fixed_pos(rect.min).constrain(false).movable(false).sense(egui::Sense::hover()).fade_in(false).default_size(rect.size()).show(ctx,|ui|{
            let(_,response)=ui.allocate_exact_size(rect.size(),egui::Sense{focusable:false,..egui::Sense::drag()});
            let response=response.on_hover_cursor(cursor);
            if response.drag_started_by(PointerButton::Primary){ctx.send_viewport_cmd(ViewportCommand::BeginResize(direction));}
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use egui::{Event,PointerButton,Pos2,RawInput,ViewportCommand,ViewportId};

    struct AppTest {ctx:Context,time:f64,maximized:bool}
    impl AppTest {
        fn new()->Self{let ctx=Context::default();crate::load_cjk_fonts(&ctx);crate::appearance::apply(&ctx,false);Self{ctx,time:0.0,maximized:false}}
        fn frame(&mut self,events:Vec<Event>)->(egui::FullOutput,Layout){
            self.time+=0.04;let mut layout=Layout{drag:Rect::NOTHING,minimize:Rect::NOTHING,maximize:Rect::NOTHING,close:Rect::NOTHING};
            let mut input=RawInput{screen_rect:Some(Rect::from_min_size(Pos2::ZERO,egui::vec2(1000.0,700.0))),time:Some(self.time),events,..Default::default()};
            input.viewports.entry(ViewportId::ROOT).or_default().maximized=Some(self.maximized);
            let output=self.ctx.run(input,|ctx|{layout=show(ctx);});(output,layout)
        }
        fn click(&mut self,pos:Pos2)->egui::FullOutput{
            self.frame(vec![Event::PointerMoved(pos),Event::PointerButton{pos,button:PointerButton::Primary,pressed:true,modifiers:Default::default()}]);
            self.frame(vec![Event::PointerButton{pos,button:PointerButton::Primary,pressed:false,modifiers:Default::default()}]).0
        }
    }
    fn commands(output:&egui::FullOutput)->&[ViewportCommand]{&output.viewport_output.get(&ViewportId::ROOT).unwrap().commands}

    #[test]
    fn custom_frame_disables_os_titlebar_and_keeps_resizing(){let viewport=native_viewport();assert_eq!(viewport.decorations,Some(false));assert_eq!(viewport.resizable,Some(true));assert_eq!(viewport.min_inner_size,Some(egui::vec2(880.0,600.0)));}

    #[test]
    fn caption_geometry_is_compact_nonoverlapping_and_theme_safe(){
        for dark in [false,true]{let mut app=AppTest::new();crate::appearance::apply(&app.ctx,dark);let(output,layout)=app.frame(vec![]);
            for rect in [layout.drag,layout.minimize,layout.maximize,layout.close]{assert!(rect.is_finite()&&rect.is_positive(),"missing custom caption");}
            for rect in [layout.minimize,layout.maximize,layout.close]{assert!(rect.top()>=layout.drag.top()+5.0&&rect.bottom()<=layout.drag.bottom()-5.0,"caption button touches resize strips or escapes titlebar");}
            assert!(layout.drag.right()<layout.minimize.left());assert!(layout.minimize.right()<layout.maximize.left());assert!(layout.maximize.right()<layout.close.left());assert!(layout.close.right()<=990.0,"caption button overlaps native resize strip");assert!(layout.close.top()>=5.0,"caption button overlaps top resize strip");
            assert!(output.shapes.iter().any(|s|matches!(&s.shape,egui::epaint::Shape::Text(t) if t.galley.text()=="AgentOS 工作台")));
        }
    }

    #[test]
    fn caption_clicks_send_only_the_requested_window_command(){
        for action in 0..4{let mut app=AppTest::new();if action==2{app.maximized=true;}let(_,layout)=app.frame(vec![]);assert!(layout.close.is_positive());
            let pos=match action{0=>layout.minimize.center(),1|2=>layout.maximize.center(),_=>layout.close.center()};
            let output=app.click(pos);let commands=commands(&output);
            assert!(!commands.iter().any(|c|matches!(c,ViewportCommand::StartDrag|ViewportCommand::BeginResize(_))),"caption button started a drag");
            assert!(commands.iter().any(|c|match (action,c){(0,ViewportCommand::Minimized(true))|(1,ViewportCommand::Maximized(true))|(2,ViewportCommand::Maximized(false))|(3,ViewportCommand::Close)=>true,_=>false}),"missing action {action}: {commands:?}");
        }
    }

    #[test]
    fn title_double_click_maximizes_and_drag_starts_native_move(){
        let mut app=AppTest::new();let(_,layout)=app.frame(vec![]);assert!(layout.drag.is_positive());let pos=layout.drag.center();
        app.click(pos);let output=app.click(pos);assert!(commands(&output).iter().any(|c|matches!(c,ViewportCommand::Maximized(true))));
        let mut app=AppTest::new();let(_,layout)=app.frame(vec![]);let pos=layout.drag.center();
        app.frame(vec![Event::PointerMoved(pos),Event::PointerButton{pos,button:PointerButton::Primary,pressed:true,modifiers:Default::default()}]);
        let(output,_)=app.frame(vec![Event::PointerMoved(pos+egui::vec2(30.0,0.0))]);assert!(commands(&output).iter().any(|c|matches!(c,ViewportCommand::StartDrag)));
    }

    #[test]
    fn frameless_edges_resize_without_capturing_the_content_area(){
        for (pos,direction) in [(egui::pos2(2.0,250.0),egui::ResizeDirection::West),(egui::pos2(998.0,250.0),egui::ResizeDirection::East),(egui::pos2(998.0,698.0),egui::ResizeDirection::SouthEast)]{
            let mut app=AppTest::new();app.frame(vec![]);app.frame(vec![]);
            let(output,_)=app.frame(vec![Event::PointerMoved(pos),Event::PointerButton{pos,button:PointerButton::Primary,pressed:true,modifiers:Default::default()}]);
            assert!(commands(&output).iter().any(|c|matches!(c,ViewportCommand::BeginResize(d) if *d==direction)),"missing edge resize: {:?}",commands(&output));
        }
        let mut app=AppTest::new();app.frame(vec![]);let output=app.click(egui::pos2(300.0,200.0));assert!(!commands(&output).iter().any(|c|matches!(c,ViewportCommand::BeginResize(_)|ViewportCommand::StartDrag)));
    }

    #[test]
    fn keyboard_focus_skips_invisible_drag_edges_and_activates_caption_button(){
        let mut app=AppTest::new();app.frame(vec![]);app.frame(vec![]);
        app.frame(vec![Event::Key{key:egui::Key::Tab,physical_key:None,pressed:true,repeat:false,modifiers:Default::default()}]);
        let(output,_)=app.frame(vec![Event::Key{key:egui::Key::Space,physical_key:None,pressed:true,repeat:false,modifiers:Default::default()}]);
        assert!(commands(&output).iter().any(|c|matches!(c,ViewportCommand::Minimized(true))),"first visible caption button not keyboard-accessible: {:?}",commands(&output));
    }

    #[test]
    fn title_press_hands_movement_to_native_window_without_threshold_delay(){
        let mut app=AppTest::new();let(_,layout)=app.frame(vec![]);let pos=layout.drag.center();
        let(output,_)=app.frame(vec![Event::PointerMoved(pos),Event::PointerButton{pos,button:PointerButton::Primary,pressed:true,modifiers:Default::default()}]);
        assert!(commands(&output).iter().any(|c|matches!(c,ViewportCommand::StartDrag)));
    }

    #[cfg(feature="accessibility")]
    #[test]
    fn caption_buttons_are_named_in_accessibility_tree(){
        let mut app=AppTest::new();app.ctx.enable_accesskit();let(output,_)=app.frame(vec![]);
        let tree=output.platform_output.accesskit_update.expect("missing native accessibility update");
        let names:Vec<_>=tree.nodes.iter().filter_map(|(_,node)|node.name()).collect();
        for label in ["最小化","最大化","关闭工作台"]{assert!(names.contains(&label),"caption inaccessible: {names:?}");}
    }
}
